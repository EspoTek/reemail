// electron-builder wants a module for the "custom" publish provider in package.json (build.publish). That provider is
// what makes it write the update info the app's updater reads (latest*.yml, the .blockmap files, and app-update.yml
// inside the app; see src/updater.js). The builds are published by CI (.github/workflows/build.yml), never by
// electron-builder, so a build that tries to publish through this stops here.
class ReemailPublisher {
  constructor() {
    throw new Error('reemail builds are published by .github/workflows/build.yml: build with --publish never');
  }
}

module.exports = ReemailPublisher;
