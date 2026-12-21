# A model that teaches itself to max an ironman

Status: phase 1 (the training environment) is built, see [rl/README.md](../rl/README.md). Nothing has been trained yet.

## Goal

Start from a new account and a model that knows the controls and nothing else. Give it one score, ticks from first login to 1,881 total. It has to find its own methods, decide what to work on next, test its own changes and keep the ones that win. Nobody reads its runs and suggests improvements.

Yardsticks, which the model never sees:

| run | ticks |
|---|---|
| maxrun16, our best local run | 501,863 |
| cairn_carbon, public ironman, 1,950 total | 408,028 |

## Decisions

1. Run the real engine inside the training process, without the client, gateway or sockets. This replaces both "raise the tick rate" and "write a new server".
2. Don't rewrite the game as a separate simulator. The rules are 1,544 RuneScript files with 151,000 lines, 70 quest folders among them. A rewrite would be wrong in places we can't see, and the model would learn the mistakes.
3. Do build one small simulator, for strategy only: a table of what each activity needs, costs and gives, filled in by the model from its own play. It plans whole runs in that table in milliseconds and checks the plans in the real engine.
4. Use three learners: one that discovers things, one that gets good at them, one that decides the order. A single network choosing an action every tick for 500,000 ticks with a reward at the end would not learn.

## Can the ticks go faster?

Yes. Runs use 20 ms ticks, so 50 a second. `rl/bench.ts` loads the unmodified engine, puts a player in with no socket (`PlayerLoading.load(name, save, null)` already allows this), and calls `World.cycle()` in a loop while the player kills chickens. Measured on the M2 with other jobs running (load average about 30), four processes at once:

| | ticks/s | ticks per CPU-second |
|---|---|---|
| today's runs, 20 ms ticks | 50 | |
| stock engine in a loop | 29 | 45 |
| nearby NPCs only | 2,250 | 2,900 |

The stock engine spends nearly all of each tick on the 8,142 NPCs in the world. The player's own turn takes under 0.1 ms. So lowering the tick rate setting alone gains little: the stock engine tops out near 45 ticks per CPU-second here. Running in-process also removes the packets, the gateway and the script's waits. I haven't measured what those cost separately.

The environment built in phase 1 goes further, because it also skips idle shops and network clean-up. With observations, action masks and routing included, four processes playing random legal actions ran at 31,500 ticks/s together. At that rate 501,863 ticks take 16 seconds, and a day is 2.7 billion ticks. Each process uses about 1 GB. This is without a network choosing the actions, which will slow it down by an amount phase 2 has to measure.

Two runs with the same seed ended on the same tile with the same XP, so experiments can be repeated exactly.

## What we take from OSRS Academy

[Their project](https://osrs-academy.org/rl) trains one 4M-weight network with PPO on 16 combat tasks. They wrote a Rust copy of the combat rules that they report at 450,000 or more steps a second per core, against about 4,000 for their engine-backed version.

Worth copying:

- A mask of legal actions, so the network never wastes samples on impossible ones.
- One token per entity (npc, object, item) going into a transformer, so it handles any scene.
- A critic that sees hidden state during training while the actor sees only what a player sees.
- Replay tests that hold the fast version to the real engine, tick for tick.
- Specialists trained on one task each, then merged into one network.

Not copied:

- Their scripted teachers. Ours would be maxkit, and the model would inherit our plan. It imitates its own best runs instead.
- Self-play. There is no opponent here.
- Their Rust kernel. It covers combat only, targets 2009 rules and is AGPL. If profiling later shows combat is the bottleneck, we write our own.

## What the model is given

Given:

- What a player's client shows: nearby npcs, objects and ground items, inventory, equipment, bank when open, stats, dialogue options, position.
- The right-click options on those things, plus walk, use item on target, and the interface buttons.
- Walking to a tile with the engine's own pathfinder.
- Ids for item, npc and object types, with no names or descriptions.

Withheld: maxkit, PLAN.md, the wiki folder, level requirements, XP rates, quest guides, and the yardsticks above.

Actions go through the same checks as the packet handlers (target visible, option exists, player not delayed). An action lasts until it finishes, fails or gets interrupted, and its cost is the ticks it used. That turns 500,000 ticks into some tens of thousands of decisions.

## Reward

The score is ticks to max, lower is better. Only that promotes a model.

The training reward for each action is

    r = -ticks/1000 + V(after) - V(before)
    V = -(1/1000) * sum over 19 skills of (998,458 - min(xp, 998,458)) / rate

`rate` is the best XP per tick the model has itself measured for that skill. All skills start with the same placeholder rate, and rates are frozen during a training round and refreshed between rounds. What that does:

- V is potential-based shaping with no discounting, so it speeds up learning without changing which plan is best.
- XP past 99 is worth nothing, and XP in a slow skill is worth more than XP in a fast one.
- Coins, items, quest points and deaths get no hand-set value. They count through the ticks they save or cost, which the value network learns.

The discovery learner has a separate bonus for new things: first XP in a skill, a new item, a new area, a changed quest variable. That bonus never touches the score.

## The three learners

### 1. Discovery

It keeps an archive of saved game states, each the cheapest known way to reach some combination of levels, quest progress, items and area (the Go-Explore method). It picks a promising state, restores it, tries things and files anything new. Saving a player takes about 0.1 ms.

Quests need this most. The ironman retro shows quests decide the time, because quest rewards get the 25x rate: Holy Grail alone pays 275,000 Prayer XP. Random play won't finish a 15-step quest. A systematic sweep might: 3,000 interactions at about 50 ticks each is 150,000 ticks, about 67 seconds on one process for one archived state. "Use item on target" multiplies that, so the sweep tries items tied to the last quest change first.

Owning the engine allows experiments a player can't run. The model can teleport, or give itself an item or level, to learn whether that is what a step needed. These are for finding rules only. Nothing enters the activity table until a run from a new account reproduces it by legal play.

### 2. Activities

PPO trains a network that is handed a target ("99 Fishing", "this item", "this quest step") and paid by the reward above. It starts training at the archived states. When it beats its own best time for a target, the run is kept and used as a training example.

Each finished activity adds a row to the table: requirements, ticks (mean and spread), and what changed. Rates are stored by level and gear, since they depend on both.

### 3. Strategy

A tree search over the activity table looks for the order with the fewest ticks. A policy and value network learns from the search results and makes the next search better, as in AlphaZero. The best plans run in the engine from a new account. Where a real run differs from the table, the table is corrected.

This is where it can find things like doing Knight's Sword before Smithing, or training a skill only as far as a quest requires.

## How it improves without you

One process, the autopilot, repeats this until stopped:

1. Pick a target. For each activity it tracks the share of the run's ticks and how fast its recent changes have been improving it. It spends most time where that product is highest, with 20% reserved for discovery so it can replace a method as well as polish it.
2. Train or explore on that target for a fixed budget of ticks.
3. Test the new version against the current one on seeds that were not used for training. Promote it only if the 95% interval for ticks saved is above zero.
4. Replan the whole run with the new activity table. Play full runs with the champion and the challenger on the same fresh seeds, and promote by the same rule.
5. Write down what was tried and the result, wins and losses, so it isn't tried again.

If 5 rounds on a target gain nothing, the target's budget halves. If the full run hasn't improved in 3 days, the discovery share goes to 60%. Every rule that a person would otherwise apply by watching runs is written here as a number.

Every promoted run is replayed in the normal app through the stock engine and real client, and only that time goes on the hiscores.

You get a daily page with the best time, what changed and the replay. You choose the compute budget and when to stop.

## Order of work

Each phase has a test it must pass before the next starts.

### Phase 1: training engine

Turn the benchmark into an environment: `reset(save, seed)`, `observe()`, `act()`, with a full world reset (shops, ground items, npcs). Keep the engine changes in a patch, like the current ones.

Result: passed on 2026-12-21. 28 recordings, 56,504 ticks, no differences.

Pass when:

- With NPC skipping off, 20 recorded runs covering combat, gathering, shops, banking, agility and a quest give the same position, XP and inventory on every tick as the stock engine.
- With it on, play is identical to play with every NPC processed. Each NPC has its own random numbers, so the far ones can't change the player's.
- 2,000 ticks/s per process with observations and masks included.

### Phase 2: one skill at a time

Pass when, from a new account and without scripts, it gets 99 in Woodcutting, Thieving and Fishing, each within 1.5 times the best ironman time we have recorded (5,144, 2,738 and 4,120 ticks), and 99 Attack at any speed. The recorded Attack times came from quest rewards, so they are no guide here.

This is the cheapest test of whether the network and the engine work together, and it shows whether the M2 is enough.

Status on 2026-12-21, after about 4 hours of training on the M2 (7.5 million ticks of learning play and 31 million of random exploring): not passed. One network, told which skill to train, gets these levels in 8,000 ticks from a new account with nothing scripted:

| Skill | Levels in three tries | XP per tick | Needed for the gate |
|---|---|---|---|
| Woodcutting | 88, 87, 88 | 56 to 59 | 129 |
| Thieving | 86, 86, 86 | 52 to 54 | 243 |
| Attack | 71, 59, 61 | 8 to 19 | any |
| Fishing | 13, 1, 22 | under 1 | 162 |

It found by itself how to skip the tutorial, drop full inventories, pickpocket, and fish with a net at Draynor. What held it back, and what fixed it:

- A charge per tick made walking into walls look good while the value network was young. Removed: episodes have a fixed length, so XP alone rewards speed.
- With rewards counted 2,000 ticks ahead, one wasted tick was lost in the value network's error and it spent a fifth of its time swapping weapons. Counting about 330 ticks ahead (a discount of 0.997 per tick) fixed most of it.
- The tutorial exit and the first fishing XP are a few exact clicks that random play rarely makes. Each save keeps the seed and clicks that led to it, so the best run to each level replays exactly and is imitated while it beats what the network expects. Imitation must not train the value network, or it stops after a few updates.
- A skill with no XP yet learned to do nothing and never left the tutorial. Two explorer processes now play at random from the rarest finds beside the training, playing about four times as many ticks as the learner, and a skill joins training once they have earned its first XP.

Still open:

- It trains where XP first came and stays there: normal trees by Lumbridge at Woodcutting 88, the women by the castle at Thieving 86. Starting a third of practice after a long random walk helped Woodcutting a little and Thieving not at all. Next to try: reward by the XP rate a place could give at the player's level, measured by the explorers, so going somewhere better shows up in the reward.
- Learning is the bottleneck: about 600 ticks a second of learning play, two thirds of the time spent on the network update. Playing during the update would add about half again. A rented GPU is the larger step.
- Imitating its fastest stretches of play, besides its best runs, copied the waste in them and set every skill back. Removed.

### Phase 3: discovery

Pass when it has found a way to gain XP in all 19 skills and has finished 5 quests on its own.

This is the phase most likely to fail. If it has not passed after 2 billion ticks, give the model more to go on, one step at a time, and record which step was needed:

1. Dialogue and quest journal text, through a small frozen text encoder.
2. Item, npc and object names through the same encoder.
3. The list of quest variables and the scripts that change them.

### Phase 4: full runs

Pass in order: any max from a new account, under 501,863 ticks, under 408,028 ticks.

### Phase 5: leave it running

Turn on the autopilot. The project works if the time keeps falling for two weeks with no human edits to the kit, the reward or the plan.

## Risks

- Quests may be out of reach without text. Phase 3 has the fallback. Without quests the model can still max, but probably not under 408,028.
- It will find engine bugs, and upstream has been closing XP and item exploits. The autopilot flags any activity over 3 times the previous best rate and leaves it out of promoted runs until someone rules on it.
- A local world has no other players, so public-server times will be worse. Shops, rocks and spawns are shared there. Treat that as a later project.
- An M2 has no CUDA. If network speed is the limit in phase 2, rent a GPU machine for phases 3 to 5. No cost estimate until phase 2 gives a sample rate.
- Local runs have no ironman flag; one player with the exchange off amounts to the same rules. The public server's iron pickup rules (`ground_pickup`) need their own check before a public run.
