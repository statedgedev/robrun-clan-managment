// Step 1 of Steam login: send the player to Steam's sign-in page.
import { baseUrl } from '../_lib.js';

export default function handler(req, res) {
  const base = baseUrl(req);
  const p = new URLSearchParams({
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.mode': 'checkid_setup',
    'openid.return_to': base + '/api/auth/callback',
    'openid.realm': base,
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select'
  });
  res.redirect(302, 'https://steamcommunity.com/openid/login?' + p.toString());
}
