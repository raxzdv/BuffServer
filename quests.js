// Desafíos por gemas. El progreso lo lleva el servidor con los minutos que de verdad han pasado; el launcher solo pide cobrar.
const QUESTS = [
  { id: 'd15', period: 'day', title: 'Calentamiento', desc: 'Juega 15 minutos hoy.', goal: 15, reward: 50, of: (p) => p.mins },
  { id: 'd60', period: 'day', title: 'Una buena partida', desc: 'Juega 60 minutos hoy.', goal: 60, reward: 120, of: (p) => p.mins },
  { id: 'w4d', period: 'week', title: 'Constancia', desc: 'Juega 4 días distintos esta semana (10 minutos o más).', goal: 4, reward: 300, of: (p) => Object.values(p.days).filter((m) => m >= 10).length },
  { id: 'w300', period: 'week', title: 'Maratón', desc: 'Juega 5 horas esta semana.', goal: 300, reward: 400, of: (p) => Object.values(p.days).reduce((a, b) => a + b, 0) }
];
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
function weekStart(t) { const d = new Date(t); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.getTime(); }

function state(u, now) {
  const week = dayKey(weekStart(now)), day = dayKey(now);
  const p = u.play || (u.play = { last: 0, week, days: {}, claimed: [] });
  if (p.week !== week) { p.week = week; p.days = {}; p.claimed = []; }
  return { p, day, week, mins: p.days[day] || 0, days: p.days, claimed: p.claimed };
}
// Suma tiempo jugado: nunca más del que ha pasado desde el último aviso (o desde que se creó la cuenta).
function addPlay(u, ms, now = Date.now()) {
  const s = state(u, now);
  const said = Math.floor(Math.min(Math.max(Number(ms) || 0, 0), 4 * 3600e3) / 60000);
  const passed = Math.floor((now - (s.p.last || u.created || now)) / 60000);
  const mins = Math.max(0, Math.min(said, passed));
  if (mins) { s.p.days[s.day] = s.mins + mins; s.p.last = now; }
  return mins;
}
const keyOf = (q, s) => q.id + ':' + (q.period === 'day' ? s.day : s.week);
function list(u, now = Date.now()) {
  const s = state(u, now);
  const dayEnds = new Date(now).setUTCHours(24, 0, 0, 0);
  return {
    dayEnds, weekEnds: weekStart(now) + 7 * 864e5,
    list: QUESTS.map((q) => ({ id: q.id, period: q.period, title: q.title, desc: q.desc, goal: q.goal, reward: q.reward, progress: Math.min(q.of(s), q.goal), claimed: s.claimed.includes(keyOf(q, s)) }))
  };
}
// Devuelve las gemas ganadas; lanza Error con un mensaje si no toca cobrar.
function claim(u, id, now = Date.now()) {
  const q = QUESTS.find((x) => x.id === id);
  if (!q) throw new Error('Ese desafío no existe.');
  const s = state(u, now);
  if (s.claimed.includes(keyOf(q, s))) throw new Error('Ya cobraste este desafío.');
  if (q.of(s) < q.goal) throw new Error('Todavía no lo completas.');
  s.claimed.push(keyOf(q, s)); u.gems += q.reward;
  return q.reward;
}
module.exports = { addPlay, list, claim };
