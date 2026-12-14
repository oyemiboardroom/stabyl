export function notify(message, tone = "ok") {
  window.dispatchEvent(new CustomEvent("stabyl:toast", { detail: { message, tone, id: Math.random() } }));
}
