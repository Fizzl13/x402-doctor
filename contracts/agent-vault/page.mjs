// What the page /vault gets as window.AgentVault: wallet.mjs, a vault's past (history.mjs), and a QR code for its address (uqr).
export * from "./wallet.mjs";
export { history, newest } from "./history.mjs";
import { encode } from "uqr";

/** A QR code of `text` as an SVG image: dark on white with a margin, as a phone wants to read it. */
export function qr(text) {
  const { size, data } = encode(text, { ecc: "M", border: 3 });
  const path = data.flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ""))).join("");
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path fill="#020708" d="${path}"/></svg>`)}`;
}
