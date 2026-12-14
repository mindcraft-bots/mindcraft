// The score of a world run: one number for each target, and one for the solution.
//
// A target's score is 0 to 100, from that target's bots alone, in two parts:
//   collecting, 60 points: per bot / (per bot + par). Nothing collected is 0, par is half, and more always
//     counts for more, by less and less. Par is what a decent run collects per bot in 10 minutes, fixed for
//     each world in worlds.json so that a run can be scored by itself and an old run scored again.
//   staying alive, 40 points: 1 / (1 + deaths per bot). No deaths is all of it, one death a bot is half.
// The parts are added, not multiplied: a target nobody collects still tells apart those who died for it and
// those who did not, and a bot that hides and never dies gets at most 40.
//
// The solution's score is the mean of its target scores, weighted by each target's weight in targets.json.
//
// A score from one run is one sample. Its range is found by drawing the run's bots again with replacement,
// target by target, many times: it shows how much the score hangs on single bots, which is a lot.

import { target as targetInfo, seeded } from './world_targets.js';

const COLLECT_POINTS = 60, ALIVE_POINTS = 40;
const DRAWS = 2000;

/** The score of one target from its bots: [{ collected, deaths }]. par is per bot for the length of the run. */
export function targetScore(bots, par) {
    if (!bots.length || !par) return null;
    const per_bot = bots.reduce((sum, r) => sum + r.collected, 0) / bots.length;
    const deaths = bots.reduce((sum, r) => sum + r.deaths, 0) / bots.length;
    return COLLECT_POINTS * per_bot / (per_bot + par) + ALIVE_POINTS / (1 + deaths);
}

function overall(by_target) {
    let total = 0, weights = 0;
    for (const [name, value] of Object.entries(by_target)) {
        if (value === null) continue;
        const weight = targetInfo(name).weight;
        total += value * weight;
        weights += weight;
    }
    return weights ? total / weights : null;
}

/**
 * @param {object[]} rows - the bots of one solution, from a run's results: target, collected, deaths.
 * @param {string[]} target_names
 * @param {object} world_info - the world's entry in worlds.json. par: { target: per bot in 10 minutes }.
 * @param {number} minutes - the length of the run. Par is taken in proportion.
 * @returns {{ targets: { name: number|null }, score: number|null, low: number|null, high: number|null, unscored: string[] }}
 *   low and high hold nine draws in ten of the score.
 */
export function scoreSolution(rows, target_names, world_info, minutes) {
    const par = (name) => world_info?.par?.[name] ? world_info.par[name] * minutes / 10 : null;
    const groups = Object.fromEntries(target_names.map(name => [name, rows.filter(r => r.target === name)]));
    const targets = Object.fromEntries(target_names.map(name => [name, targetScore(groups[name], par(name))]));
    const score = overall(targets);
    // the same draws every time, so that a run scored twice gives the same range
    const rng = seeded('score', ...rows.map(r => `${r.target}${r.index}${r.repeat ?? 0}:${r.collected}:${r.deaths}`));
    const draws = [];
    for (let i = 0; i < DRAWS && score !== null; i++) {
        const drawn = {};
        for (const name of target_names) {
            const bots = groups[name];
            drawn[name] = targetScore(bots.map(() => bots[Math.floor(rng() * bots.length)]), par(name));
        }
        draws.push(overall(drawn));
    }
    draws.sort((a, b) => a - b);
    return {
        targets, score,
        low: draws.length ? draws[Math.floor(draws.length * 0.05)] : null,
        high: draws.length ? draws[Math.floor(draws.length * 0.95)] : null,
        unscored: target_names.filter(name => groups[name].length && targets[name] === null),
    };
}
