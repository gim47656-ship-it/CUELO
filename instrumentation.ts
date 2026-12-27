// Production starts these services from the Rust server. The Next dev
// adapter must not load them in the edge graph or during prerendering.
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { startServices } = await import("./native/server/engine");
    const { services } = await import("./lib/server/services");
    await startServices(services);
  }
}
