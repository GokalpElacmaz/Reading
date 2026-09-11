// Learn more https://docs.expo.io/guides/customizing-metro
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// The pdf.js library and worker ship as `.txt` under assets/pdfjs so they can be
// pulled in with require() and written to disk for the extraction WebView.
config.resolver.assetExts.push('txt');

module.exports = config;
