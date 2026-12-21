window.started = (caption) => {
  if (caption?.startsWith("Recording")) document.querySelector("span")!.textContent = caption
}
window.__TAURI_INTERNALS__.invoke<string | null>("recording_caption").then(window.started)
