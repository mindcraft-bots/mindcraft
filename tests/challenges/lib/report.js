// Turns the rows of a run into a summary: one table of solutions, one of courses by solution, and the failures.

const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
const fmt = (value, digits = 1) => Number(value).toFixed(digits);

function table(header, rows) {
    const widths = header.map((h, i) => Math.max(String(h).length, ...rows.map(row => String(row[i]).length)));
    const line = (row) => '| ' + row.map((cell, i) => String(cell).padEnd(widths[i])).join(' | ') + ' |';
    return [line(header), '| ' + widths.map(w => '-'.repeat(w)).join(' | ') + ' |', ...rows.map(line)].join('\n');
}

export function summarize(results, courses, solution_names, title = 'Challenge') {
    const of = (solution, course) => results.filter(r => r.solution === solution && (!course || r.course === course));
    const overall = solution_names.map(name => {
        const rows = of(name);
        const wins = rows.filter(r => r.success);
        return [
            name, rows.length, fmt(mean(rows.map(r => r.score))), `${fmt(100 * wins.length / Math.max(rows.length, 1), 0)}%`,
            `${fmt(100 * mean(rows.map(r => r.progress ?? 0)), 0)}%`,
            rows.reduce((sum, r) => sum + r.deaths, 0), fmt(mean(rows.map(r => r.damage))), fmt(mean(rows.map(r => r.still))),
            wins.length ? fmt(mean(wins.map(r => r.time))) : '-', rows.reduce((sum, r) => sum + r.griefed, 0), rows.reduce((sum, r) => sum + (r.flooded ?? 0), 0),
        ];
    });
    const per_course = courses.map(course => [
        course.name,
        ...solution_names.map(name => {
            const rows = of(name, course.name);
            if (!rows.length) return '-';
            const wins = rows.filter(r => r.success);
            const deaths = rows.reduce((sum, r) => sum + r.deaths, 0);
            const damage = mean(rows.map(r => r.damage));
            // wins/runs, score, then time for the wins or how far the failures got, then harm
            const detail = wins.length ? `${fmt(mean(wins.map(r => r.time)), 0)}s` : `${fmt(100 * mean(rows.map(r => r.progress ?? 0)), 0)}% there`;
            return `${wins.length}/${rows.length} ${fmt(mean(rows.map(r => r.score)), 0).padStart(3)} ${detail}${damage >= 0.5 ? ` dmg ${fmt(damage, 0)}` : ''}${deaths ? ` ☠${deaths}` : ''}${rows.some(r => r.flooded) ? ` flooded ${rows.reduce((sum, r) => sum + r.flooded, 0)}` : ''}`;
        }),
    ]);
    const failures = results.filter(r => !r.success).map(r => [
        r.solution, r.course,
        r.targets ? `${r.kills}/${r.targets} killed` : r.items_wanted ? `${r.items}/${r.items_wanted} items` : r.closest != null ? `${r.closest} of ${r.start_distance} blocks` : '-',
        r.end_distance ?? '-', r.deaths, fmt(r.damage), fmt(r.still, 0), r.attempts,
        (r.note || '').replace(/\|/g, '/').replace(/^last: /, '').substring(0, 90),
    ]);
    return [
        `# ${title[0].toUpperCase() + title.slice(1)} results`, '',
        'Score is 0 to 100 per run, weighted the way the suite ranks its goals: see its README.',
        'Progress is how much of the way agents got on average, counting failed runs by their closest approach, or their share of the items or of the kills.',
        'Still is seconds spent without moving a block. Time is the mean over successful runs. Griefed is protected blocks lost. Flooded is blocks of water where a course wants none.', '',
        table(['solution', 'runs', 'score', 'success', 'progress', 'deaths', 'damage/run', 'still s/run', 'time s', 'griefed', 'flooded'], overall), '',
        'Per course: successes/runs, mean score, mean time of the successes (or how far the failures got), mean damage and deaths if any.', '',
        table(['course', ...solution_names], per_course), '',
        ...(failures.length ? ['Failed runs: how far each got, where it ended up, and what its last command reported.', '',
            table(['solution', 'course', 'how far', 'ended at (blocks)', 'deaths', 'damage', 'still s', 'attempts', 'last report'], failures), ''] : []),
    ].join('\n');
}
