/**
 * Read-only filter for what the page may ask Home Assistant.
 *
 * The browser is signed in with the add-on's own access, which is that of an
 * administrator, so the proxy only lets through WebSocket commands known to
 * read. It is an allowlist: a command it has never heard of is refused, and
 * the affected card shows an error instead of something changing in the home.
 */
const READ_COMMANDS = new Set([
  'ping',
  'supported_features',
  'render_template',
  'validate_config',
  'auth/current_user',
  'auth/sign_path',
  'camera/capabilities',
  'energy/fossil_energy_consumption',
  'energy/solar_forecast',
  'energy/validate',
  'entity/source',
  'integration/descriptions',
  'lovelace/config',
  'lovelace/resources',
  'media_player/browse_media',
  'media_source/browse_media',
  'media_source/resolve_media',
  'number/device_class_convertible_units',
  'search/related',
  'sensor/device_class_convertible_units',
  'sensor/numeric_device_classes',
  'trace/contexts',
  'usage_prediction/common_control',
  'weather/convertible_units',
]);

/** Matched against the last path segment: "config/area_registry/list", "history/history_during_period". */
const READ_VERB = /^((un)?subscribe(_\w+)?|get(_\w+)?|list(_\w+)?|(\w+_)?info|\w+_during_period|(\w+_)?stream)$/;

/** Reads that would put credentials or other add-ons' options on the page. */
const PRIVATE = /^(supervisor|hassio|backup|cloud|webhook|esphome|thread|otbr|application_credentials)\//;

export function isReadCommand(type: unknown): boolean {
  if (typeof type !== 'string' || PRIVATE.test(type)) return false;
  return READ_COMMANDS.has(type) || READ_VERB.test(type.split('/').at(-1)!);
}

/** Whether the page may fetch this path over HTTP (GET and HEAD only). */
export function isReadablePath(pathname: string): boolean {
  return !/^\/(auth|api\/(hassio|hassio_ingress|backup|cloud))(\/|$)/i.test(decodeURIComponent(pathname));
}
