using Fido2NetLib;
using Fido2NetLib.Objects;
using Microsoft.AspNetCore.WebUtilities;
using System.Security.Cryptography;
using System.Text.Json;

namespace Voxpane.Auth.Services;

public sealed class WebAuthnService
{
    private readonly Fido2 _fido;
    private readonly string _origin;
    private readonly byte[] _id;
    private readonly byte[] _key;
    private readonly byte[] _userHandle;
    private readonly Dictionary<string, (AssertionOptions Options, long Deadline)> _pending = [];

    public static WebAuthnService? Create(IConfigurationSection configuration)
    {
        string origin = configuration["Origin"] ?? "";
        if(!Uri.TryCreate(origin, UriKind.Absolute, out var uri) || uri.Scheme != "https"
            || uri.HostNameType != UriHostNameType.Dns || origin != uri.GetLeftPart(UriPartial.Authority)
            || uri.UserInfo.Length != 0)
        {
            throw new InvalidOperationException("WebAuthn:Origin must be a canonical HTTPS origin.");
        }

        if(configuration["CredentialId"] is null && configuration["PublicKey"] is null && configuration["UserHandle"] is null)
        {
            return null;
        }
        return new WebAuthnService(uri, configuration);
    }

    private WebAuthnService(Uri uri, IConfigurationSection configuration)
    {
        _origin = uri.GetLeftPart(UriPartial.Authority);
        _id = Decode(configuration["CredentialId"]);
        _key = Decode(configuration["PublicKey"]);
        _ = new CredentialPublicKey(_key);
        _userHandle = Decode(configuration["UserHandle"]);
        _fido = new Fido2(new Fido2Configuration
        {
            RPID = uri.Host,
            RPName = "Voxpane",
            Origins = new HashSet<string> { _origin },
            Timeout = 60000
        });
    }

    private static byte[] Decode(string? value)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(value);
        return WebEncoders.Base64UrlDecode(value);
    }

    public AssertionOptions Challenge()
    {
        var options = _fido.GetAssertionOptions(new GetAssertionOptionsParams
        {
            AllowedCredentials = [new PublicKeyCredentialDescriptor(_id)],
            UserVerification = UserVerificationRequirement.Required
        });
        lock(_pending)
        {
            long now = Environment.TickCount64;
            foreach(var pair in _pending)
            {
                if(pair.Value.Deadline <= now)
                {
                    _pending.Remove(pair.Key);
                }
            }
            _pending.Add(WebEncoders.Base64UrlEncode(options.Challenge), (options, now + 60000));
        }
        return options;
    }

    public async Task<bool> VerifyAsync(AuthenticatorAssertionRawResponse assertion, CancellationToken ct)
    {
        if(assertion.Response?.ClientDataJson is null || assertion.Response.AuthenticatorData is null
            || assertion.Response.Signature is null || !_id.AsSpan().SequenceEqual(assertion.RawId)
            || assertion.Id != WebEncoders.Base64UrlEncode(_id)
            || assertion.Type != PublicKeyCredentialType.PublicKey)
        {
            return false;
        }

        try
        {
            using var document = JsonDocument.Parse(assertion.Response.ClientDataJson);
            var data = document.RootElement;
            if(data.ValueKind != JsonValueKind.Object
                || !data.TryGetProperty("challenge", out var challenge) || challenge.ValueKind != JsonValueKind.String
                || !data.TryGetProperty("origin", out var origin) || !origin.ValueEquals(_origin)
                || (data.TryGetProperty("crossOrigin", out var cross) && cross.ValueKind != JsonValueKind.False))
            {
                return false;
            }

            AssertionOptions options;
            lock(_pending)
            {
                if(!_pending.Remove(challenge.GetString()!, out var entry) || entry.Deadline <= Environment.TickCount64)
                {
                    return false;
                }
                options = entry.Options;
            }

            await _fido.MakeAssertionAsync(new MakeAssertionParams
            {
                AssertionResponse = assertion,
                OriginalOptions = options,
                StoredPublicKey = _key,
                StoredSignatureCounter = 0,
                IsUserHandleOwnerOfCredentialIdCallback = (args, _) =>
                    Task.FromResult(_userHandle.AsSpan().SequenceEqual(args.UserHandle))
            }, ct);
            return true;
        }
        catch(Exception ex) when(ex is Fido2VerificationException or JsonException or CryptographicException
            or ArgumentException or FormatException or InvalidOperationException)
        {
            return false;
        }
    }
}
