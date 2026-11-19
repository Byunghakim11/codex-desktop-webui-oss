// Only OS/runtime discovery needed by owned helper processes. Provider keys,
// cookies, SSH sockets and arbitrary application settings are not inherited.
const ALLOWED=new Set(['path','pathext','systemroot','windir','comspec','programfiles','programfiles(x86)','programw6432','localappdata','appdata','userprofile','homedrive','homepath','temp','tmp','lang','lc_all','home','xdg_config_home','xdg_data_home']);
export function childEnvironment(source=process.env){return Object.fromEntries(Object.entries(source).filter(([key])=>ALLOWED.has(key.toLowerCase())));}
