import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const hash = data => createHash("sha256").update(data).digest();
const encode = data => data.toString("base64url");
const host = "auth.example.org";
const origin = `https://${host}`;
const id = encode(randomBytes(32));
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const { x, y } = publicKey.export({ format: "jwk" });
// COSE EC2, ES256, P-256
const cose = Buffer.concat([
  Buffer.from("a5010203262001215820", "hex"), Buffer.from(x, "base64url"),
  Buffer.from("225820", "hex"), Buffer.from(y, "base64url")
]);

function assertion(challenge, site = origin, flags = 5, rp = host) {
  const client = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: site }));
  const auth = Buffer.concat([hash(rp), Buffer.from([flags, 0, 0, 0, 1])]);
  return {
    id, rawId: id, type: "public-key", clientExtensionResults: {},
    response: {
      clientDataJSON: encode(client), authenticatorData: encode(auth),
      signature: encode(sign("sha256", Buffer.concat([auth, hash(client)]), privateKey))
    }
  };
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function localAddress() {
  const server = createServer();
  const url = await listen(server);
  server.close();
  return url;
}

async function enroll(t) {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  await session.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true
  } });
  const requests = [];
  const url = `${origin}/voxpane/enroll`;
  await page.route("**/*", route => {
    requests.push(route.request().url());
    return route.request().url() === url
      ? route.fulfill({ path: new URL("../auth/enroll.html", import.meta.url).pathname })
      : route.abort();
  });
  await page.goto(url);
  await page.click("#register");
  await page.waitForSelector("#config", { timeout: 5000 });
  const lines = (await page.inputValue("#config")).split("\n");
  const values = Object.fromEntries(lines.map(line => line.match(/^(\w+): "([\w-]+)"$/).slice(1)));
  assert.deepEqual(requests, [url]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  return { page, values };
}

test("before enrollment only health and metrics are available", { timeout: 15000 }, async t => {
  const base = await localAddress();
  const metrics = await localAddress();
  const env = { ...process.env, ASPNETCORE_URLS: base, Instrumentation__MetricsListenUrl: metrics };
  for (const key of Object.keys(env)) {
    if (/^WebAuthn(__|:)/i.test(key)) delete env[key];
  }
  env.WebAuthn__Origin = origin;
  const start = settings => {
    const child = spawn("dotnet", ["bin/Debug/net11.0/Voxpane.Auth.dll"], {
      cwd: new URL("../auth/", import.meta.url), env: { ...env, ...settings }, stdio: "ignore"
    });
    t.after(() => child.kill());
    return child;
  };
  const partial = start({ WebAuthn__CredentialId: id });
  const [code, signal] = await once(partial, "exit");
  assert.ok(code !== 0 || signal);
  const child = start({});
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null);
    if ((await fetch(`${base}/api/health`).catch(() => null))?.ok) break;
    await delay(50);
  }
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
  for (const route of ["challenge", "verify"]) {
    assert.equal((await fetch(`${base}/voxpane/auth/${route}`, { method: "POST" })).status, 404);
  }
  assert.match(await (await fetch(`${metrics}/metrics`)).text(), /http_server_request_duration/);
});

test("WebAuthn gates OpenCode pairing", { timeout: 20000 }, async t => {
  const enrollment = process.env.TEST_ENROLLMENT === "1" ? await enroll(t) : null;
  const dir = await mkdtemp(join(tmpdir(), "voxpane-"));
  const path = join(dir, "service.json");
  let calls = 0;
  let redemptions = 0;
  let result = { token: "test_session_token", extra: "omit" };
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET") {
      assert.equal(req.url, "/auth/connect/example_code");
      assert.equal(req.headers.accept, "application/json");
      assert.equal(req.headers.authorization, undefined);
      redemptions++;
      if (!result) res.writeHead(302, { Location: "/unexpected" });
      res.end(JSON.stringify(result));
      return;
    }
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/pair");
    assert.equal(req.headers.authorization, `Basic ${Buffer.from("opencode:test").toString("base64")}`);
    calls++;
    res.end(JSON.stringify({ code: "example_code", expires_in: 60 }));
  });
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const url = await listen(server);
  await writeFile(path, JSON.stringify({ url, password: "test" }));
  const base = await localAddress();
  const metrics = await localAddress();
  const child = spawn("dotnet", ["bin/Debug/net11.0/Voxpane.Auth.dll"], {
    cwd: new URL("../auth/", import.meta.url),
    env: {
      ...process.env, ASPNETCORE_URLS: base, OpenCode__RegistrationPath: path,
      Instrumentation__MetricsListenUrl: metrics, WebAuthn__Origin: origin,
      WebAuthn__CredentialId: enrollment?.values.webauthn_credential_id ?? id,
      WebAuthn__PublicKey: enrollment?.values.webauthn_public_key ?? encode(cose),
      WebAuthn__UserHandle: enrollment?.values.webauthn_user_handle ?? encode(randomBytes(32))
    }
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => output += data);
  t.after(() => child.kill());
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) assert.fail(output);
    if ((await fetch(`${base}/api/health`).catch(() => null))?.ok) break;
    await delay(50);
  }
  const post = (route, body) => fetch(`${base}/voxpane/auth/${route}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  const challenge = async () => {
    const response = await post("challenge", {});
    assert.equal(response.status, 200, output);
    const options = await response.json();
    assert.equal(options.userVerification, "required");
    assert.equal(options.rpId, host);
    assert.equal(options.allowCredentials[0].id, id);
    return options.challenge;
  };
  const verify = body => post("verify", body);
  if (enrollment) {
    const options = await (await post("challenge", {})).json();
    const credential = await enrollment.page.evaluate(async json => {
      const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(json);
      return (await navigator.credentials.get({ publicKey })).toJSON();
    }, options);
    const response = await verify(credential);
    assert.equal(response.status, 200, output);
    assert.deepEqual(await response.json(), { token: result.token });
    assert.equal(calls, 1);
    return;
  }
  for (const args of [["https://other.example.org"], [origin, 1], [origin, 5, "other.example.org"]]) {
    assert.equal((await verify(assertion(await challenge(), ...args))).status, 401, output);
  }
  const bad = assertion(await challenge());
  bad.response.signature = assertion("different").response.signature;
  assert.equal((await verify(bad)).status, 401, output);
  const wrongKey = assertion(await challenge());
  wrongKey.rawId = wrongKey.id = encode(randomBytes(32));
  assert.equal((await verify(wrongKey)).status, 401, output);
  assert.ok([400, 401].includes((await verify({})).status), output);
  assert.equal(calls, 0);
  const valid = assertion(await challenge());
  const attempts = await Promise.all([verify(valid), verify(valid)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 401], output);
  const success = attempts.find(r => r.ok);
  assert.equal(success.headers.get("cache-control"), "no-store");
  assert.deepEqual(await success.json(), { token: result.token });
  assert.equal(calls, 1);
  assert.equal(redemptions, 1);
  for (result of [{}, { token: " " }, null]) {
    assert.equal((await verify(assertion(await challenge()))).status, 502);
  }
  assert.doesNotMatch(output, /example_code|test_session_token/);
  await writeFile(path, "{}");
  assert.equal((await verify(assertion(await challenge()))).status, 502);
  assert.match(await (await fetch(`${metrics}/metrics`)).text(), /http_server_request_duration/);
  for (let i = 0; i < 60; i++) {
    if ((await post("challenge", {})).status === 429) return;
  }
  assert.fail("Expected rate limiting");
});
