// Who is signed in, and are they let into the clan?
import { who, send } from './_lib.js';
export default async function handler(req, res) {
  try {
    const u = await who(req);
    if (!u) return send(res, 200, { signedIn: false, needCode: !!process.env.CLAN_CODE });
    send(res, 200, { signedIn: true, ...u });
  } catch (e) { send(res, 500, { error: e.message }); }
}
