// Small, deterministic PDF with selectable text, an internal link, a web
// link and a disallowed URL. The red stripe identifies page 3 in native tests.
export function samplePdf() {
  const pages = Array.from({ length: 20 }, (_, i) => `${4 + 2 * i} 0 R`)
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  for (const [i, ref] of pages.entries()) {
    const text = `${i === 2 ? "1 0 0" : "0 0 1"} rg 10 450 380 100 re f
0 0 0 rg BT /F1 22 Tf 30 380 Td (Sample text on page ${i + 1}) Tj ET\n`
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600]
      /Resources << /Font << /F1 3 0 R >> >> /Contents ${parseInt(ref) + 1} 0 R
      /Annots [
        << /Subtype /Link /Rect [20 300 180 340] /Dest [${pages[15]} /Fit] >>
        << /Subtype /Link /Rect [200 300 360 340] /A << /S /URI /URI (https://example.org/pdf) >> >>
        << /Subtype /Link /Rect [20 180 180 220] /A << /S /URI /URI (javascript:alert) >> >>
      ] >>`, `<< /Length ${text.length} >>\nstream\n${text}endstream`)
  }
  let pdf = "%PDF-1.7\n", table = "0000000000 65535 f \n"
  objects.forEach((value, i) => {
    table += `${String(pdf.length).padStart(10, "0")} 00000 n \n`
    pdf += `${i + 1} 0 obj\n${value}\nendobj\n`
  })
  return Buffer.from(`${pdf}xref\n0 ${objects.length + 1}\n${table}trailer
<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`)
}

export async function servePdf(route) {
  const file = new URL(route.request().url()).pathname.split("/").pop()
  const origin = "https://answer.localhost"
  const headers = {
    "Access-Control-Allow-Origin": "null",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; script-src ${origin} 'wasm-unsafe-eval'; worker-src blob:; connect-src ${origin}; style-src ${origin} 'unsafe-inline'; img-src data: blob:; font-src ${origin} data: blob:; base-uri 'none'; form-action 'none'`,
  }
  if (file === "document.pdf") return route.fulfill({ contentType: "application/pdf", body: samplePdf(), headers })
  const path = file === "viewer.html" ? "../frontend/pdf.html" : `../ui/dist/pdf/${new URL(route.request().url()).pathname.slice(5)}`
  return route.fulfill({ path: new URL(path, import.meta.url).pathname, headers })
}
