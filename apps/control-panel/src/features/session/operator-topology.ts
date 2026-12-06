/** Isolated development presentation topology; owner APIs independently authorize requests. */
export const operatorBrowserOrigin = "http://localhost:13000";
export const operatorOwnerOrigins = Object.freeze({
  identity: "http://identity.bthwani.localhost:3211",
  dsh: "http://dsh.bthwani.localhost:3212",
  wlt: "http://wlt.bthwani.localhost:3213",
});
