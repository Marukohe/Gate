import renderer from 'mermaid/dist/mermaid.min.js?url';

// An opaque frame may be denied network access to a Gate on the LAN. Fetch
// the bundled script once from the app's own origin and pass it as a Blob.
let library: Promise<Blob> | undefined;
function loadRenderer() {
  library ??= fetch(renderer).then(response => {
    if (!response.ok) throw new Error('Mermaid unavailable');
    return response.blob();
  }).catch(error => {
    library = undefined;
    throw error;
  });
  return library;
}

// Keep both Mermaid's layout DOM and untrusted labels in an opaque origin. The
// diagram source crosses a message port, never the HTML parser in Gate.
export function renderMermaid(code: string, dark: boolean, done: (src: string | null) => void) {
  const frame = document.createElement('iframe');
  frame.sandbox.add('allow-scripts');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:1024px;height:768px;visibility:hidden';
  const nonce = crypto.getRandomValues(new Uint32Array(4)).join('');
  frame.srcdoc = `<!doctype html>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
    <script nonce="${nonce}">
      onmessage = async ({ data, ports: [port] }) => {
        try {
          await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.nonce = '${nonce}';
            script.src = URL.createObjectURL(data.library);
            script.onload = resolve;
            script.onerror = reject;
            document.head.append(script);
          });
          mermaid.initialize({
            startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
            theme: data.dark ? 'dark' : 'neutral', htmlLabels: false, fontFamily: 'system-ui, sans-serif',
          });
          const { svg } = await mermaid.render('diagram', data.code);
          const image = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
          const { width, height } = image.viewBox.baseVal;
          if (!width || !height) throw new Error('Missing diagram size');
          image.setAttribute('width', width);
          image.setAttribute('height', height);
          port.postMessage(new XMLSerializer().serializeToString(image));
        } catch {
          port.postMessage(null);
        }
      };
    </script>`;
  const { port1, port2 } = new MessageChannel();
  const timeout = window.setTimeout(() => finish(null), 15000);
  function dispose() {
    clearTimeout(timeout);
    port1.close();
    frame.remove();
  }
  function finish(svg: string | null) {
    dispose();
    // As an image the SVG cannot execute scripts, navigate or fetch external assets.
    done(svg ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) : null);
  }
  port1.onmessage = ({ data }) => finish(data);
  frame.onload = async () => {
    try {
      const library = await loadRenderer();
      frame.contentWindow?.postMessage({ code, dark, library }, '*', [port2]);
    } catch {
      if (frame.isConnected) finish(null);
    }
  };
  document.body.append(frame);
  return dispose;
}
