/** Remove tokens and e-mail addresses from text that goes to the server log, and bound its length. */
export function redactSecrets(text) {
  return String(text).slice(0, 4000)
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/((?:access|refresh|id)?_?token|authorization|secret|api_?key)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1$2[redacted]")
    .replace(/\b(?:sk-|eyJ|rt_|at_)[-_.A-Za-z0-9]{12,}/g, "[redacted]")
    // Opaque tokens carry no marker: any long run mixing letters and digits goes too.
    .replace(/(?=[-\w.+/=~]*\d)(?=[-\w.+/=~]*[A-Za-z])[-\w.+/=~]{20,}/g, "[redacted]")
    .replace(/[^\s"'<>@]+@[^\s"'<>@]+\.[^\s"'<>@]+/g, "[email]")
    .replace(/\s+/g, " ")
    .slice(0, 500);
}
