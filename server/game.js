const {
  CONFIG, TILE, applyPowerup, collides,
  TEAMS, normalizeTeam, appearanceFor, MODE, MODES, modeById,
  factionOf, statsKeyFor, startBlocker, collapsePlan,
} = require('../public/shared.js');

const TICK_MS = 1000 / 30;

// Random tiles, with the mode's spawn zones kept walkable and any open area cut off
// by hard walls sealed, so every spawn can always reach every other.
function generateMap(cfg, mode, roster) {
  const n = cfg.GRID_SIZE;
  const spawns = mode.spawns(n, roster);
  const clear = mode.clearZones(n);
  const from = spawns.length ? spawns[0].y * n + spawns[0].x : 0;

  for (let attempt = 0; attempt < 200; attempt++) {
    const grid = new Array(n * n);
    for (let i = 0; i < grid.length; i++) {
      const r = Math.random();
      grid[i] = r < cfg.HARD_WALL_CHANCE ? TILE.HARD
        : r < cfg.HARD_WALL_CHANCE + cfg.SOFT_BLOCK_CHANCE ? TILE.SOFT
        : TILE.EMPTY;
    }

    for (const i of clear) grid[i] = TILE.EMPTY;
    for (const sp of spawns) grid[sp.y * n + sp.x] = TILE.EMPTY;

    // Flood fill through everything that isn't a hard wall.
    const seen = new Uint8Array(n * n);
    const stack = [from];
    seen[from] = 1;
    while (stack.length) {
      const i = stack.pop();
      const x = i % n, y = (i / n) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= n || ny >= n) continue;
        const j = ny * n + nx;
        if (!seen[j] && grid[j] !== TILE.HARD) { seen[j] = 1; stack.push(j); }
      }
    }

    if (!spawns.every(sp => seen[sp.y * n + sp.x])) continue;
    for (let i = 0; i < grid.length; i++) if (!seen[i]) grid[i] = TILE.HARD;
    return grid;
  }
  throw new Error('Could not generate a connected map');
}

class Room {
  constructor(code, io) {
    this.code = code;
    this.io = io;
    this.players = new Map(); // socket id -> { id, name, team }
    this.hostId = null;
    this.state = 'lobby';     // 'lobby' | 'playing'
    this.mode = MODES[MODE.FFA];
    this.match = null;
    // People who arrived while a match was running. They watch it, take no part, and
    // are seated as ordinary players when it ends.
    this.spectators = new Map(); // socket id -> { id, name, token }
  }

  roster() {
    return [...this.players.values()];
  }

  broadcastLobby() {
    const roster = this.roster();
    this.io.to(this.code).emit('lobby', {
      code: this.code,
      hostId: this.hostId,
      state: this.state,
      mode: this.mode.id,
      teams: this.mode.teams,
      maxPlayers: this.mode.maxPlayers,
      // The client builds its mode picker from this, so a new mode needs no client
      // change. `available` is why a 5+ player team lobby can't drop back to FFA.
      modes: Object.values(MODES).map(m => ({
        id: m.id, label: m.label, blurb: m.blurb, maxPlayers: m.maxPlayers,
        available: roster.length <= m.maxPlayers,
      })),
      blocker: startBlocker(this.mode, roster),
      players: roster.map(p => ({ id: p.id, name: p.name, team: p.team })),
    });
  }

  // The thinner side, so joiners land on a balanced team by default. Players keep a
  // team even in a solo mode, so flipping modes never leaves anyone unassigned.
  smallestTeam() {
    const counts = new Map(TEAMS.map(t => [t, 0]));
    for (const p of this.players.values()) counts.set(p.team, (counts.get(p.team) || 0) + 1);
    return TEAMS.reduce((best, t) => (counts.get(t) < counts.get(best) ? t : best), TEAMS[0]);
  }

  // `token` is the player's private key to their seat: it is never broadcast, and
  // presenting it is the only way back into a match after a dropped connection.
  // `accountId` is the signed-in account behind the seat (null for a guest), for the leaderboard.
  addPlayer(id, name, token, accountId = null) {
    this.players.set(id, { id, name, team: this.smallestTeam(), token, accountId });
    if (!this.hostId) this.hostId = id;
    this.broadcastLobby();
  }

  addSpectator(id, name, token, accountId = null) {
    this.spectators.set(id, { id, name, token, accountId });
  }

  setMode(id) {
    if (this.state !== 'lobby') return false;
    const next = MODES[id];
    // Refuse a mode that can't seat everyone already here.
    if (!next || next === this.mode || this.players.size > next.maxPlayers) return false;
    this.mode = next;
    this.broadcastLobby();
    return true;
  }

  setTeam(id, team) {
    if (this.state !== 'lobby' || !this.mode.teams) return false;
    if (!this.mode.teams.includes(team)) return false;
    const p = this.players.get(id);
    if (!p || p.team === team) return false;
    p.team = team;
    this.broadcastLobby();
    return true;
  }

  startBlocker() {
    return startBlocker(this.mode, this.roster());
  }

  removePlayer(id, force = false) {
    if (this.spectators.delete(id)) return;
    // Mid-match a dropped connection holds the seat instead of ending the player's
    // match: they stay in play (and vulnerable) so they can rejoin, until the grace
    // period runs out (see expireDisconnected).
    const seat = this.match && this.match.players.get(id);
    if (seat && !force) {
      seat.disconnectedAt = Date.now();
      return;
    }
    this.players.delete(id);
    if (this.hostId === id) this.hostId = this.players.keys().next().value || null;
    if (this.match) {
      const mp = this.match.players.get(id);
      if (mp) mp.alive = false;
      this.checkGameOver();
    }
    this.broadcastLobby();
  }

  start() {
    const cfg = { ...CONFIG };
    const mode = this.mode;
    const n = cfg.GRID_SIZE;
    const roster = this.roster();
    const spawns = mode.spawns(n, roster);

    // One stats block per side: teammates get the same object by reference, which is
    // what makes powerup tiers shared. `activeBombs` stays per player -- everyone
    // gets their own budget of the shared limit. Lives are per player too.
    const statsBySide = new Map();
    const statsFor = key => {
      if (!statsBySide.has(key)) statsBySide.set(key, mode.startStats(cfg));
      return statsBySide.get(key);
    };
    const seats = new Map();   // group -> next colour seat

    const players = new Map();
    roster.forEach((p, i) => {
      const team = normalizeTeam(p.team);
      const group = mode.teams ? team : 'solo';
      const seat = seats.get(group) || 0;
      seats.set(group, seat + 1);
      players.set(p.id, {
        id: p.id, name: p.name, team,
        token: p.token, accountId: p.accountId ?? null,
        appearance: appearanceFor(mode, team, seat),
        x: spawns[i].x + 0.5, y: spawns[i].y + 0.5,
        alive: true, lives: mode.startLives, activeBombs: 0, lastMoveAt: 0,
        stats: statsFor(statsKeyFor(mode, p)),
      });
    });

    this.state = 'playing';
    this.match = {
      cfg, n, mode,
      grid: generateMap(cfg, mode, roster),
      gridDirty: false,
      players,
      bombs: new Map(),  // tile index -> { x, y, owner, explodeAt, range }
      flames: [],        // one per explosion: { tiles: Set<index>, until, hit: Set<player id> }
      powerups: new Map(),    // tile index -> POWERUP type; lies there until walked over
      powerupsDirty: false,
      startAt: Date.now() + cfg.COUNTDOWN,
      over: false,
    };
    const side = Math.floor(Math.random() * 4);
    this.match.collapse = {
      side,
      plan: collapsePlan(cfg, n, side),
      // Time zero of the plan is the first line's warning, which leads its drop.
      t0: this.match.startAt + cfg.COLLAPSE_DELAY - cfg.COLLAPSE_WARNING,
      gone: new Set(),
    };

    this.io.to(this.code).emit('start', this.startPayload());
    this.broadcastLobby();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  // Everything a client needs to build the match view, as it stands right now. Sent to
  // everyone at the start, and to a single player who rejoins partway through (a
  // negative countdown just means the match has already begun).
  startPayload() {
    const m = this.match;
    return {
      config: m.cfg,
      countdown: m.startAt - Date.now(),
      mode: m.mode.id,
      collapseSide: m.collapse.side,
      teams: m.mode.teams,
      grid: m.grid.join(''),
      players: [...m.players.values()].map(publicPlayer),
    };
  }

  // Take back a seat held for a dropped player. The tick only sends the grid and the
  // powerups when they change, so flag both to refill the rejoiner's picture.
  rejoin(id, token) {
    const m = this.match;
    if (!m || m.over) {
      // In the lobby a seat is just the roster entry: coming back with its token keeps
      // it, instead of leaving the old connection behind as a ghost beside a new one.
      const p = this.players.get(id);
      return !!p && !!token && p.token === token;
    }
    const seat = m.players.get(id);
    if (!seat || !token || seat.token !== token) return false;
    delete seat.disconnectedAt;
    m.gridDirty = true;
    m.powerupsDirty = true;
    return true;
  }

  // The id a token holds: its seat in the running match, or its place in the lobby.
  seatFor(token) {
    if (!token) return null;
    const m = this.match;
    const seats = m && !m.over ? m.players : this.players;
    for (const p of seats.values()) if (p.token === token) return p.id;
    return null;
  }

  // A dropped player's seat, found by name, for someone who has lost their key. Only
  // seats nobody is connected to can be taken this way.
  seatByName(name) {
    const m = this.match;
    if (!m || m.over) return null;
    const want = String(name).toLowerCase();
    for (const p of m.players.values()) {
      if (p.disconnectedAt && String(p.name).toLowerCase() === want) return { id: p.id, token: p.token };
    }
    return null;
  }

  // Seats held too long are given up. Returns true if that ended the match.
  expireDisconnected(m, now) {
    for (const p of [...m.players.values()]) {
      if (p.disconnectedAt && now - p.disconnectedAt > m.cfg.RECONNECT_GRACE) this.removePlayer(p.id, true);
    }
    return m.over;
  }

  handleMove(id, pos) {
    const m = this.match;
    if (!m || m.over || Date.now() < m.startAt) return;
    const p = m.players.get(id);
    if (!p || !p.alive || p.fallStart != null || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;

    // Light sanity check: reject teleports and walking into walls/blocks.
    const now = Date.now();
    const elapsed = Math.min(now - (p.lastMoveAt || now - TICK_MS), 500) / 1000;
    const maxDist = p.stats.speed * elapsed * 1.5 + 0.25;
    const dist = Math.hypot(pos.x - p.x, pos.y - p.y);
    if (dist > maxDist || collides(m.grid, m.n, pos.x, pos.y, m.cfg.PLAYER_SIZE, null)) {
      this.io.to(id).emit('correction', { x: p.x, y: p.y });
      return;
    }
    p.x = pos.x;
    p.y = pos.y;
    p.lastMoveAt = now;
  }

  handleBomb(id, pos) {
    if (pos) this.handleMove(id, pos);
    const m = this.match;
    if (!m || m.over || Date.now() < m.startAt) return;
    const p = m.players.get(id);
    if (!p || !p.alive || p.fallStart != null || p.activeBombs >= p.stats.maxBombs) return;
    const tx = Math.floor(p.x), ty = Math.floor(p.y);
    const i = ty * m.n + tx;
    if (m.bombs.has(i)) return;
    // Range is fixed when the bomb is laid, so a bomb's reach can't change under
    // the player -- and it still resolves correctly if the owner is gone by then.
    m.bombs.set(i, { x: tx, y: ty, owner: id, explodeAt: Date.now() + m.cfg.FUSE_TIME, range: p.stats.blastRange });
    p.activeBombs++;
  }

  tick() {
    const m = this.match;
    const now = Date.now();
    if (this.expireDisconnected(m, now)) return;

    // Tiles still alight from earlier ticks.
    m.flames = m.flames.filter(f => f.until > now);
    const burning = new Set();
    for (const f of m.flames) for (const t of f.tiles) burning.add(t);

    // A bomb goes off when its fuse runs out, or the moment a blast covers its tile --
    // whether that blast is from this tick or still burning from an earlier one. Each
    // explosion feeds its tiles back into `burning`, so chains resolve in this one pass.
    let due;
    while ((due = [...m.bombs.entries()].find(([i, b]) => b.explodeAt <= now || burning.has(i)))) {
      for (const t of this.explode(due[0], due[1], now)) burning.add(t);
    }
    this.burn(m);

    this.collapse(m, now);

    // Powerups sit in their own map, so blasts never touch them -- only walking
    // over one picks it up, and only the living can do that.
    for (const p of m.players.values()) {
      if (!p.alive) continue;
      const i = Math.floor(p.y) * m.n + Math.floor(p.x);
      const type = m.powerups.get(i);
      if (type === undefined) continue;
      m.powerups.delete(i);
      m.powerupsDirty = true;
      applyPowerup(p, type, m.cfg);   // a capped stat swallows it with no effect
      // In a team mode p.stats is shared, so this levels the whole team at once.
    }

    const state = {
      players: [...m.players.values()].map(publicPlayer),
      bombs: [...m.bombs.values()].map(b => ({ x: b.x, y: b.y, explodeAt: b.explodeAt - now })),
      flames: [...burning],
    };
    if (m.gridDirty) { state.grid = m.grid.join(''); m.gridDirty = false; }
    if (m.powerupsDirty) {
      state.powerups = [...m.powerups].map(([i, t]) => ({ x: i % m.n, y: (i / m.n) | 0, t }));
      m.powerupsDirty = false;
    }
    this.io.to(this.code).emit('state', state);

    this.checkGameOver();
  }

  // Each explosion costs a player it touches one life, once: its flames burn for a while,
  // and standing in them (or running through) doesn't charge again. A second bomb's blast
  // is a new explosion and does. The flame remembers who it has hit, so that record
  // expires with it.
  burn(m) {
    for (const p of m.players.values()) {
      if (!p.alive) continue;
      const i = Math.floor(p.y) * m.n + Math.floor(p.x);
      for (const f of m.flames) {
        if (!f.tiles.has(i) || f.hit.has(p.id)) continue;
        f.hit.add(p.id);
        if (--p.lives <= 0) { p.alive = false; break; }
      }
    }
  }

  // Tiles that have gone black are gone for good: whatever stood on them goes too, and
  // a player whose tile is gone starts to fall. Once falling there is no way back.
  collapse(m, now) {
    const c = m.collapse;
    if (now >= c.t0) {
      for (const [i, s] of c.plan.byTile) {
        if (c.gone.has(i) || now < c.t0 + s.blackAt) continue;
        c.gone.add(i);
        if (m.grid[i] !== TILE.EMPTY) { m.grid[i] = TILE.EMPTY; m.gridDirty = true; }
        const b = m.bombs.get(i);
        if (b) {
          m.bombs.delete(i);
          const owner = m.players.get(b.owner);
          if (owner) owner.activeBombs--;
        }
        if (m.powerups.delete(i)) m.powerupsDirty = true;
      }
    }
    for (const p of m.players.values()) {
      if (!p.alive) continue;
      if (p.fallStart == null) {
        if (c.gone.has(Math.floor(p.y) * m.n + Math.floor(p.x))) p.fallStart = now;
      } else if (now - p.fallStart >= m.cfg.FALL_TIME) {
        p.alive = false;
      }
    }
  }

  explode(index, bomb, now) {
    const m = this.match;
    m.bombs.delete(index);
    const owner = m.players.get(bomb.owner);
    if (owner) owner.activeBombs--;

    const tiles = [index];
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (let r = 1; r <= bomb.range; r++) {
        const x = bomb.x + dx * r, y = bomb.y + dy * r;
        if (x < 0 || y < 0 || x >= m.n || y >= m.n) break;
        const i = y * m.n + x;
        if (m.grid[i] === TILE.HARD) break;
        tiles.push(i);
        if (m.grid[i] === TILE.SOFT) {
          m.grid[i] = TILE.EMPTY;
          m.gridDirty = true;
          const drops = m.mode.drops;
          if (drops.length && Math.random() < m.cfg.POWERUP_DROP_CHANCE) {
            m.powerups.set(i, drops[Math.floor(Math.random() * drops.length)]);
            m.powerupsDirty = true;
          }
          break;
        }
      }
    }
    m.flames.push({ tiles: new Set(tiles), until: now + m.cfg.EXPLOSION_DURATION, hit: new Set() });
    return tiles;
  }

  checkGameOver() {
    const m = this.match;
    if (!m || m.over) return;
    const alive = [...m.players.values()].filter(p => p.alive && this.players.has(p.id));
    // A side is a team in a team mode, or a single player otherwise. The match runs
    // until at most one side has anybody left.
    const sides = new Set(alive.map(p => factionOf(m.mode, p)));
    if (sides.size > 1) return;

    m.over = true;
    clearInterval(this.timer);
    const winner = alive[0] || null;
    this.io.to(this.code).emit('gameOver', {
      mode: m.mode.id,
      winnerTeam: m.mode.teams && winner ? winner.team : null,
      winnerId: m.mode.teams ? null : (winner ? winner.id : null),
      winnerName: winner ? winner.name : null,
      survivors: alive.map(p => p.name),
    });
    this.reportResult(m, winner);
    this.state = 'lobby';
    // Anyone still disconnected when it ends is gone for good.
    for (const id of [...this.players.keys()]) {
      if (m.players.get(id) && m.players.get(id).disconnectedAt) this.players.delete(id);
    }
    // Spectators join the lobby like everyone else (they were admitted only if they'd fit).
    for (const s of this.spectators.values()) {
      if (this.players.size < this.mode.maxPlayers) {
        this.players.set(s.id, { id: s.id, name: s.name, team: this.smallestTeam(), token: s.token, accountId: s.accountId });
      }
    }
    this.spectators.clear();
    if (!this.players.has(this.hostId)) this.hostId = this.players.keys().next().value || null;
    this.match = null;
    this.broadcastLobby();
    // A match can end with nobody left to notice (every seat timed out), so the host
    // of this room gets told rather than waiting for a connection event.
    if (this.onMatchEnd) this.onMatchEnd();
  }

  // Free-for-all leaderboard: the winner gets a win, and everyone else who started the match a
  // loss, including anyone who left or dropped out before the end. Only `ranked` modes count
  // (plain free-for-all), and draws (nobody left standing) aren't recorded. The account
  // service ignores guests and only counts matches with at least two signed-in players.
  reportResult(m, winner) {
    if (!this.onResult || !m.mode.ranked || !winner) return;
    const winnerId = winner.accountId ?? null;
    const loserIds = [...m.players.values()]
      .filter(p => p !== winner && p.accountId != null)
      .map(p => p.accountId);
    if ((winnerId === null ? 0 : 1) + loserIds.length < 2) return;
    try { this.onResult(winnerId, loserIds); } catch (err) { console.error(err); }
  }

  destroy() {
    clearInterval(this.timer);
  }
}

function publicPlayer(p) {
  // Stats are flattened out of the (possibly shared) block so the client keeps
  // reading them straight off the player.
  return {
    id: p.id, name: p.name, team: p.team, appearance: p.appearance,
    x: p.x, y: p.y, alive: p.alive, lives: p.lives,
    fallAge: p.fallStart == null ? null : Date.now() - p.fallStart,
    maxBombs: p.stats.maxBombs, blastRange: p.stats.blastRange,
    speed: p.stats.speed, levels: p.stats.levels,
  };
}

module.exports = { Room };
