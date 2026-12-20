const app = require('./app.json');

module.exports = ({ config = app.expo }) => ({
  ...config,
  version: process.env.APP_VERSION || config.version || app.expo.version,
});
