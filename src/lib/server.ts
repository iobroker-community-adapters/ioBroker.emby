/** Server address of the settings, split into its parts. */
export interface ServerAddress {
    /** Address without protocol, e.g. `192.168.0.100:8096` */
    address: string;
    /** Use https/wss */
    secure: boolean;
}

// The address is often copied from the browser, i.e. with http:// in front or a space at the end; neither gives
// a usable URL. A trailing slash is kept: behind a reverse proxy `host/emby/` can work where `host/emby` is
// only answered with a redirect, which a WebSocket does not follow.
/**
 * Reads the server address entered in the settings.
 *
 * @param ip server address of the settings
 * @param isSSL https option of the settings
 */
export function parseServer(ip: string | undefined, isSSL: boolean): ServerAddress {
    const text = String(ip ?? '').trim();
    const protocol = /^([a-z]+):\/\//i.exec(text);
    return {
        address: protocol ? text.substring(protocol[0].length) : text,
        // an explicit https:// must never end in an unencrypted connection, the API key is part of the request
        secure: !!isSSL || /^(https|wss)$/i.test(protocol?.[1] ?? ''),
    };
}
