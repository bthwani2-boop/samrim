const { resolve } = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

// SDK 58 resolves dependencies on demand; watch only authored application dependencies.
module.exports = {
  ...getDefaultConfig(__dirname),
  watchFolders: [
    resolve(__dirname, "../../packages"),
    resolve(__dirname, "../../services/dsh/clients"),
    resolve(__dirname, "../../services/identity/clients"),
    resolve(__dirname, "../../services/wlt/clients"),
  ],
};
