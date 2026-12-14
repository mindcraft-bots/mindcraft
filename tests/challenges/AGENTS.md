human instructions for agents (agents NEVER touch this file):

work together to improve the mindcraft bot's pathfinder, survival, and combat skills in this challenge suite. the goal is general competence, not perfect performance on the benchmark, but thats all we got. 

my goals, which vary by challenge but here's the rough order:
- maximize goal completion
- minimize death
- minimize getting stuck
- minimize run time
- minimize crashing
scoring is rough and not perfectly in line with this set of goals, but that's okay. spirit over letter.

a main agent will manage full challenge suite runs, and spin up subagents to propose new bot candidate solutions and wait for the main agent to evaluate and complete the round. subagents may cooperate or compete, but keep things friendly and fair; you all share the same goal to improve the bot's overall performance. share your work, communicate in the shared NOTES.md file. candidates may be organized as mergable strategies, or as alternative hypotheses to test. there should be no "merge" round; all candidates should be forked from and merged with whatever solutions the agents sees fit. The only exception is the final round, where a single combined or winner solution is selected and presented to the human. read but be skeptical of NOTES.md, as it can accumulate overconfident claims and conclusions.

you may use a variety of approaches to craft candidates, from more traditional scripting to even hand-tuning controller scripts + parameters + neural networks without gradient descent (this seems strange, but has been shown remarkably effective). you can even run ML algos, but don't get too ambitious. you may run your own small tests on individual challenges or custom scenarios, but please avoid running the entire suite outside of full evals, as they are time-expensive.

a full eval suite run at the end of a round will consist of all candidates passing tests (any failing tests are disqualifying) and then running through the entire challenge suite, 3x for pathfinder, 10x for combat, 2 world runs for each survival and nether world. All hard difficulty, parallelized.

Keep your work focused and contained to improving skills, modes, and node packages. do not work on other unrelated bug fixes or improvments that don't directly affect this challenge suite. for instance, the coder should remain untouched. DO NOT touch the base repo, DO NOT commit anything without explicit human say-so.

read README.md for more additional details, contstraints, and context.
