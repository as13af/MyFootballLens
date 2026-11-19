// A drawing as a Key moment: a clip around it for its player (or team), listed in the Moments panel and ready for playlists.
import { S, template, playerById, ownerOf, tagOwner } from './state.js';
import { createTag } from './tags.js';

/** The moment drawing `d` belongs to: one at its time, for its player or team (a shared drawing: anyone's). */
export const keyMomentOf = (d) => S.tags.find((t) => t.moment != null && Math.abs(t.moment - d.t) < 0.2
  && (!ownerOf(d) || tagOwner(t) === ownerOf(d)));

/** Make `d` a Key moment (unless it is one): a "Key moment" clip around it (lead / lag from the template, past the
 *  end of its live shapes), for its player, with `note` as the moment's text. Returns { tag, made }. */
export async function makeKeyMoment(d, note = '') {
  const have = keyMomentOf(d);
  if (have) return { tag: have, made: false };
  const btn = template().buttons.find((b) => b.code === 'Key moment')
    || template().buttons.find((b) => b.team_scope === 'none' && b.kind === 'instant')
    || { code: 'Key moment', lead: 4, lag: 4 };
  const p = playerById(d.player_id);
  const team = p?.team ?? (d.team === 'A' || d.team === 'B' ? d.team : null);
  const tag = await createTag({
    code: btn.code, team, player_id: p ? p.id : null, for_team: !p && team ? 1 : 0, moment: d.t, note: note.trim(),
    start: Math.max(0, d.t - (+btn.lead || 4)),
    end: Math.min(S.duration || Infinity, (d.end_t ?? d.t) + Math.max(1, +btn.lag || 4)),
  });
  return { tag, made: true };
}
