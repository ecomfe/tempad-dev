export function isExtensionUrl(url: URL): boolean {
  return url.protocol === 'chrome-extension:' || url.protocol === 'moz-extension:'
}
