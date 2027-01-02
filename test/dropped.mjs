/**
 * Stands in for a proxy that drops connections: the first loads of some pages get no answer. When the browser had opened
 * the connection ahead of time, it asks again by itself, within some ms and twice at most (2026-12-27). That is still the
 * same load, or the program would never notice anything.
 *
 * `left`: how many loads still fail, for each address. `drop(request)` closes the connection of one that has to.
 */
export function dropLoads(left) {
  const last = {};
  const drop = (req) => {
    const same = Date.now() - last[req.url] < 100;
    if (!same && !left[req.url]) return false;
    if (!same) left[req.url]--;
    last[req.url] = Date.now();
    req.destroy();
    return true;
  };
  return { left, drop };
}
