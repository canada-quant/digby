/**
 * SUP-8 — compile the Shortcuts actions (App Intents) into the MAIN APP target.
 *
 * App Intents that open the app (and the AppShortcutsProvider that surfaces
 * them in Shortcuts / Spotlight / Siri) must live in the app itself, not in an
 * extension. @bacons/apple-targets links targets/widget/_shared into both the
 * app and the widget (AgentEntity, the App Group store); this plugin adds the
 * app-only file: it copies plugins/ios-intents/*.swift into ios/<Project>/
 * and registers each with the main target's Sources build phase.
 *
 * Re-run `npx expo prebuild --clean` after editing the Swift file.
 */

const fs = require('fs');
const path = require('path');
const { IOSConfig, withDangerousMod, withXcodeProject } = require('expo/config-plugins');

const SOURCE_DIR = path.join(__dirname, 'ios-intents');
const FILES = ['DigbyAppIntents.swift'];

function withDigbyAppIntents(config) {
  config = withDangerousMod(config, [
    'ios',
    async (cfg) => {
      const projectName = IOSConfig.XcodeUtils.getProjectName(cfg.modRequest.projectRoot);
      const dest = path.join(cfg.modRequest.platformProjectRoot, projectName);
      fs.mkdirSync(dest, { recursive: true });
      for (const file of FILES) fs.copyFileSync(path.join(SOURCE_DIR, file), path.join(dest, file));
      return cfg;
    },
  ]);

  config = withXcodeProject(config, (cfg) => {
    const project = cfg.modResults;
    const projectName = IOSConfig.XcodeUtils.getProjectName(cfg.modRequest.projectRoot);
    for (const file of FILES) {
      const filepath = `${projectName}/${file}`;
      if (!project.hasFile(filepath)) {
        IOSConfig.XcodeUtils.addBuildSourceFileToGroup({ filepath, groupName: projectName, project });
      }
    }
    return cfg;
  });

  return config;
}

module.exports = withDigbyAppIntents;
