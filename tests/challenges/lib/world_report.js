// Turns the rows of world runs into a summary: for each target how much each solution's bots collected and how
// often they died, what they died of, and every bot on a line of its own.

import { scoreSolution } from './world_score.js';
import { target as targetInfo } from './world_targets.js';

const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
const median = (values) => {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const fmt = (value, digits = 1) => Number(value).toFixed(digits);

export function table(header, rows) {
    const widths = header.map((h, i) => Math.max(String(h).length, ...rows.map(row => String(row[i]).length)));
    const line = (row) => '| ' + row.map((cell, i) => String(cell).padEnd(widths[i])).join(' | ') + ' |';
    return [line(header), '| ' + widths.map(w => '-'.repeat(w)).join(' | ') + ' |', ...rows.map(line)].join('\n');
}

/** A cause of death with the names taken out, so that every "was slain by Zombie" is one cause. */
export function plainCause(cause, agent) {
    if (!cause) return 'unknown';
    return cause.replace(new RegExp(agent, 'g'), '').replace(/\s+/g, ' ').trim();
}

/**
 * @param {object[]} rows - one per bot, from runBot.
 * @param {string[]} solution_names
 * @param {string[]} target_names
 */
export function summarize(rows, solution_names, target_names, title = 'World run', scoring = null) {
    const of = (solution, target) => rows.filter(r => r.solution === solution && (!target || r.target === target));
    // the score, when the world has a par for its targets: see score.js
    const scores = scoring ? solution_names.map(solution => scoreSolution(of(solution), target_names, scoring.world_info, scoring.minutes)) : [];
    const whole = (value) => value === null || value === undefined ? '-' : fmt(value, 0);
    const score_rows = scores.map((s, i) => [
        solution_names[i], s.score === null ? '-' : fmt(s.score), s.score === null ? '-' : `${fmt(s.low)} to ${fmt(s.high)}`,
        ...target_names.map(name => whole(s.targets[name])),
    ]);
    const scored = scores.some(s => s.score !== null);
    const by_target = [];
    for (const target of target_names) for (const solution of solution_names) {
        const bots = of(solution, target);
        if (!bots.length) continue;
        const got = bots.map(r => r.collected);
        by_target.push([
            target, solution, bots.length, fmt(mean(got)), fmt(median(got)), Math.max(...got),
            `${bots.filter(r => r.collected === 0).length}/${bots.length}`,
            bots.reduce((sum, r) => sum + r.deaths, 0), fmt(mean(bots.map(r => r.deaths)), 2),
            `${bots.filter(r => r.deaths === 0).length}/${bots.length}`,
            fmt(mean(bots.map(r => r.damage)), 0), fmt(mean(bots.map(r => r.idle)), 0), fmt(mean(bots.map(r => r.still)), 0),
            fmt(mean(bots.map(r => r.travelled)), 0), Math.min(...bots.map(r => r.lowest_y)),
        ]);
    }
    // the result: for each target, everything its bots collected and every death they had, a solution to a column
    const sum = (bots, key) => bots.reduce((total, r) => total + r[key], 0);
    const totals = target_names.map(target => [
        target, of(solution_names[0], target).length,
        ...solution_names.flatMap(solution => [sum(of(solution, target), 'collected'), sum(of(solution, target), 'deaths')]),
    ]);
    totals.push(['all targets', of(solution_names[0]).length, ...solution_names.flatMap(solution => ['', sum(of(solution), 'deaths')])]);
    const overall = solution_names.map(solution => {
        const bots = of(solution);
        const requests = bots.reduce((sum, r) => sum + r.requests, 0);
        return [
            solution, bots.length, bots.reduce((sum, r) => sum + r.deaths, 0), fmt(mean(bots.map(r => r.deaths)), 2),
            `${bots.filter(r => r.deaths === 0).length}/${bots.length}`, `${bots.filter(r => r.collected === 0).length}/${bots.length}`,
            fmt(mean(bots.map(r => r.damage)), 0), fmt(mean(bots.map(r => r.idle)), 0), fmt(mean(bots.map(r => r.still)), 0),
            requests ? `${fmt(100 * bots.reduce((sum, r) => sum + r.requests_gained, 0) / requests, 0)}%` : '-',
            bots.reduce((sum, r) => sum + r.restarts, 0),
        ];
    });
    // what they died of, most common first, with day and night apart
    const causes = new Map();
    for (const r of rows) for (const death of r.death_list) {
        const key = plainCause(death.cause, r.agent);
        if (!causes.has(key)) causes.set(key, Object.fromEntries(solution_names.map(name => [name, { day: 0, night: 0 }])));
        causes.get(key)[r.solution][death.phase === 'night' ? 'night' : 'day']++;
    }
    const cause_rows = [...causes.entries()]
        .sort((a, b) => Object.values(b[1]).reduce((s, c) => s + c.day + c.night, 0) - Object.values(a[1]).reduce((s, c) => s + c.day + c.night, 0))
        .map(([cause, counts]) => [cause, ...solution_names.map(name => `${counts[name].day + counts[name].night} (${counts[name].day} day, ${counts[name].night} night)`)]);
    const several_runs = rows.some(r => r.repeat > 0);
    const bots = [...rows].sort((a, b) => target_names.indexOf(a.target) - target_names.indexOf(b.target) || a.index - b.index || solution_names.indexOf(a.solution) - solution_names.indexOf(b.solution) || (a.repeat ?? 0) - (b.repeat ?? 0))
        .map(r => [
            `${r.target} ${r.index}${several_runs ? ` run ${(r.repeat ?? 0) + 1}` : ''}`, r.solution, r.collected, r.deaths, fmt(r.damage, 0), fmt(r.idle, 0), fmt(r.still, 0), r.lowest_y,
            `${r.requests_gained}/${r.requests}`, r.searches,
            r.death_list.map(d => `${fmt(d.t, 0)}s y${d.at[1]} ${plainCause(d.cause, r.agent)}`).join('; ').substring(0, 110) || (r.note || '-'),
        ]);
    return [
        `# ${title}`, '',
        'Each bot starts on the surface with a kit and one thing to collect, and is asked for it again and again until the time is up. There is no number to reach.',
        'Collected is what a bot holds of its target at the end. Deaths do not end a run: the bot comes back at its start with its things.',
        'Idle is seconds the driver waited after rounds that brought nothing. Still is seconds without moving a block. Lowest is the lowest y any bot reached.', '',
        ...(scored ? [
            '## Score', '',
            'A target scores 0 to 100: up to 60 for what its bots collected against the world\'s par (half of it at par), up to 40 for staying alive (half of it at one death a bot).',
            `The score is the mean over targets, weighted ${target_names.map(name => `${name} ${targetInfo(name).weight}`).join(', ')}. The range holds nine in ten of the scores got by drawing the run's bots again: where two solutions' ranges overlap, this run does not tell them apart.`, '',
            table(['solution', 'score', 'range', ...target_names], score_rows), '',
        ] : []),
        '## Result: total collected and total deaths, by target', '',
        'Collected is never added across targets: a log and a diamond are not the same thing.', '',
        table(['target', several_runs ? 'bots (all runs)' : 'bots', ...solution_names.flatMap(name => [`${name} collected`, `${name} deaths`])], totals), '',
        '## Detail', '',
        table(['target', 'solution', 'bots', 'mean', 'median', 'most', 'got none', 'deaths', 'per bot', 'never died', 'damage', 'idle s', 'still s', 'travelled', 'lowest y'], by_target), '',
        'Every target together. Requests that paid is the share of collect requests that brought something in.', '',
        table(['solution', 'bots', 'deaths', 'per bot', 'never died', 'got none', 'damage', 'idle s', 'still s', 'requests that paid', 'agent restarts'], overall), '',
        ...(cause_rows.length ? ['What they died of.', '', table(['cause', ...solution_names], cause_rows), ''] : ['Nobody died.', '']),
        'Every bot. The same target and number is the same start and kit for every solution.', '',
        table(['bot', 'solution', 'collected', 'deaths', 'damage', 'idle s', 'still s', 'lowest y', 'paid/requests', 'searches', 'deaths: when, depth, cause'], bots), '',
    ].join('\n');
}
