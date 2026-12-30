import type { ImageContent } from '@earendil-works/pi-ai';
import type { Agent, RunOutcome, Seen, ThreadSession } from './agent.ts';
import type { Chat, IncomingPost, ThreadPost } from './chat.ts';
import type { AllowedUsers, ModelChoice } from './config.ts';
import { errorMessage } from './error.ts';
import { attachments, formatJob, formatPosts, formatScheduled, trailingModel } from './input.ts';
import { startRun } from './metrics.ts';
import type { ScheduledJob } from './scheduler.ts';

export interface ThreadsOptions {
  botUserId: string;
  /** The tools each username may have the agent call. Unset lets everyone call every tool. */
  allowedUsers: AllowedUsers | undefined;
  /** Idle sessions are closed after this long, and reopened from their file on the next post. */
  idleMs: number;
  /** Whether the post that starts a thread may pick its model, with a trailing `/model provider/model[:thinking]`. */
  pickModel: boolean;
  /** The emoji, by name, the bot reacts with to a post that starts a thread. Unset: none. */
  reaction: string | undefined;
}

/** What every thread shares. */
interface ThreadContext {
  agent: Agent;
  chat: Chat;
  options: ThreadsOptions;
}

const TYPING_INTERVAL_MS = 3_000;

/** A run of a job people set up in schedules.json: its prompt, given to the agent as a post from its owner. */
export interface ScheduledRun {
  /** The job's name. */
  name: string;
  /** The user it runs as, who counts as one of the thread's authors from then on. */
  owner: { id: string; name: string };
  prompt: string;
  /** The model a new thread runs on, instead of MODEL. */
  model?: ModelChoice;
}

/** What comes due in a thread: one of the agent's scheduled jobs, or a user-scheduled run, with its `done`. */
type Due = { job: ScheduledJob } | { run: ScheduledRun; done: () => void };

/**
 * One agent session per thread. Threads start with a DM or a mention of the bot, or with a run of a
 * user-scheduled job, and from then on every post in them reaches the agent, as do the thread's
 * scheduled jobs when they come due. Runs are serialized per thread: posts arriving during a run are
 * handed over together once it ends.
 */
export class Threads {
  readonly #context: ThreadContext;
  readonly #threads = new Map<string, Thread>();
  /** Threads closing after idling, by root id. One started meanwhile waits for the close. */
  readonly #closing = new Map<string, Promise<void>>();
  #closed = false;

  constructor(agent: Agent, chat: Chat, options: ThreadsOptions) {
    this.#context = { agent, chat, options };
  }

  handle(post: IncomingPost): void {
    const { agent, chat, options } = this.#context;
    if (this.#closed || post.userId === options.botUserId || post.type) return;
    const rootId = post.rootId || post.id;
    const known = this.#threads.has(rootId) || agent.hasSession(rootId);
    if (!known && !post.direct && !post.mentioned) return;
    // Typing shows only in the thread, which whoever wrote a new root post hasn't opened. Known
    // threads are skipped, as a root post may come again once it's answered.
    if (options.reaction && !known && !post.rootId) {
      chat.react(post.id, options.reaction).catch((error: unknown) => console.error(`Thread ${rootId}: reacting failed:`, error));
    }
    this.#thread(post.channelId, rootId, post.id).wake();
  }

  /**
   * Runs `run` in the thread `rootId`, in `channelId`, once the thread is done with what it is running.
   * A thread the bot has just started gets its session then, on `run.model`. Resolves once the run is
   * over, or dropped as the bot shuts down.
   */
  runScheduled(channelId: string, rootId: string, run: ScheduledRun): Promise<void> {
    if (this.#closed) {
      console.warn(`Thread ${rootId}: shutting down, so scheduled "${run.name}" is dropped`);
      return Promise.resolve();
    }
    return this.#thread(channelId, rootId, rootId).schedule(run);
  }

  /** The thread `rootId`, started now if it isn't running, by `firstPostId`. */
  #thread(channelId: string, rootId: string, firstPostId: string): Thread {
    let thread = this.#threads.get(rootId);
    if (!thread) {
      const created = new Thread(this.#context, channelId, rootId, firstPostId, this.#closing.get(rootId), () => this.#retire(rootId, created));
      this.#threads.set(rootId, created);
      thread = created;
    }
    return thread;
  }

  /** Resolves once every running thread finishes. */
  async idle(): Promise<void> {
    // A run that ends may start another, for what came in as it ended.
    for (let running = this.#running(); running.length; running = this.#running()) await Promise.all(running);
  }

  #running(): Promise<void>[] {
    return [...this.#threads.values()].flatMap((t) => t.running ?? []);
  }

  /** Stops taking posts and jobs, lets running threads finish their current run, and closes every session. */
  async close(): Promise<void> {
    this.#closed = true;
    const threads = [...this.#threads.values()];
    this.#threads.clear();
    await Promise.all([...threads.map((t) => t.close()), ...this.#closing.values()]);
  }

  /** Forgets the thread and closes it. A thread started in its place waits for the close. */
  #retire(rootId: string, thread: Thread): void {
    if (this.#threads.get(rootId) === thread) this.#threads.delete(rootId);
    const closing: Promise<void> = thread
      .close()
      .catch((error: unknown) => console.error(`Thread ${rootId}: closing failed:`, error))
      .finally(() => {
        if (this.#closing.get(rootId) === closing) this.#closing.delete(rootId);
      });
    this.#closing.set(rootId, closing);
  }
}

class Thread {
  readonly #context: ThreadContext;
  readonly #channelId: string;
  readonly #rootId: string;
  /** The post that brought the bot in, which may pick the thread's model. */
  readonly #firstPostId: string;
  /** The close of the thread's previous session, if it's still closing: both write to its file. */
  readonly #previous: Promise<void> | undefined;
  /** Has Threads forget this thread and close it. */
  readonly #retire: () => void;
  running: Promise<void> | undefined;
  #session: ThreadSession | undefined;
  #pending = false;
  /** Scheduled jobs and runs that came due, run after any new posts, in turn. */
  readonly #due: Due[] = [];
  /**
   * Whether the current run may call a tool, by its name. The session's tool guard asks it through
   * #open's allowTools, and it is set anew before each run. That's safe only because a thread's runs
   * never overlap: were a scheduled job to run during a post's run, each would get the other's tools.
   */
  #allowed: (toolName: string) => boolean = () => false;
  #idleTimer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(context: ThreadContext, channelId: string, rootId: string, firstPostId: string, previous: Promise<void> | undefined, retire: () => void) {
    this.#context = context;
    this.#channelId = channelId;
    this.#rootId = rootId;
    this.#firstPostId = firstPostId;
    this.#previous = previous;
    this.#retire = retire;
  }

  wake(): void {
    if (this.#closed) return;
    this.#pending = true;
    this.#start();
  }

  due(job: ScheduledJob): void {
    if (this.#closed) {
      // The scheduler has already taken it off, or moved it on to its next time, so this run of it is lost.
      console.warn(`Thread ${this.#rootId}: closing, so scheduled job ${job.id} is dropped`);
      return;
    }
    this.#due.push({ job });
    this.#start();
  }

  /** Runs `run` once the thread is done with what it is running, and resolves once it is over or dropped. */
  schedule(run: ScheduledRun): Promise<void> {
    if (this.#closed) {
      console.warn(`Thread ${this.#rootId}: closing, so scheduled "${run.name}" is dropped`);
      return Promise.resolve();
    }
    return new Promise((done) => {
      this.#due.push({ run, done });
      this.#start();
    });
  }

  /**
   * Lets the current run finish, then closes the session. Posts that came in meanwhile stay unseen, so
   * the thread's next run picks them up.
   */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#idleTimer);
    await this.running;
    // The agent's own jobs are in the session, which arms them again when it reopens.
    for (const due of this.#due.splice(0)) {
      if ('run' in due) {
        console.warn(`Thread ${this.#rootId}: closing, so scheduled "${due.run.name}" is dropped`);
        due.done();
      }
    }
    const session = this.#session;
    this.#session = undefined;
    await session?.close();
  }

  #start(): void {
    this.running ??= this.#run().finally(() => {
      this.running = undefined;
      if (this.#closed) return;
      // A run's `done` lets others act before this: what they bring in comes too late for the loop.
      if (this.#pending || this.#due.length) this.#start();
      else this.#scheduleIdle();
    });
  }

  async #run(): Promise<void> {
    const { chat } = this.#context;
    clearTimeout(this.#idleTimer);
    chat.typing(this.#channelId, this.#rootId);
    const typing = setInterval(() => chat.typing(this.#channelId, this.#rootId), TYPING_INTERVAL_MS);
    try {
      await this.#previous;
      while (!this.#closed && (this.#pending || this.#due.length)) {
        const due = this.#pending ? undefined : this.#due.shift();
        this.#pending = false;
        const endRun = startRun();
        try {
          if (!due) endRun(await this.#answerPosts());
          else if ('job' in due) endRun(await this.#runJob(await this.#open(), due.job));
          else endRun(await this.#runScheduled(due.run));
        } catch (error) {
          endRun('failed');
          console.error(`Thread ${this.#rootId} failed:`, error);
          await chat.reply(this.#channelId, this.#rootId, `Sorry, something went wrong: ${errorMessage(error)}`).catch(() => {});
        } finally {
          if (due && 'run' in due) due.done();
        }
      }
    } finally {
      clearInterval(typing);
    }
  }

  /** The thread's session, opened on `model` if it is new. */
  async #open(model?: ModelChoice): Promise<ThreadSession> {
    return (this.#session ??= await this.#context.agent.openSession(this.#rootId, {
      model,
      allowTools: (toolName) => this.#allowed(toolName),
      onScheduled: (due) => this.due(due),
    }));
  }

  /** Answers the thread's new posts, and says how the run ended, if there was one. */
  async #answerPosts(): Promise<RunOutcome['stop'] | undefined> {
    const { agent, chat } = this.#context;
    // A new thread's posts may pick its model, so its session waits for them.
    const isNew = !this.#session && !agent.hasSession(this.#rootId);
    const seen: Seen = isNew ? { createAt: 0, userIds: new Set() } : (await this.#open()).seen();
    const unseen = (await chat.threadPosts(this.#rootId)).filter((p) => p.createAt > seen.createAt);
    if (!unseen.length) return;
    let picked: { model?: ModelChoice; posts: ThreadPost[] };
    try {
      picked = isNew ? this.#pickModel(unseen) : { posts: unseen };
    } catch (error) {
      // Without a session, the thread is new again once it closes: the next post that brings the bot
      // in starts it afresh, and may pick another model.
      this.#retire();
      await chat.reply(this.#channelId, this.#rootId, `Sorry, I can't run on that model: ${errorMessage(error)}`);
      return;
    }
    const { model, posts } = picked;
    const session = await this.#open(model);

    // A post's author may be one no longer looked up, deleted since: the id stands in for the
    // name, and #allowTools turns tools off for them instead. Answering must not fail: that
    // would leave the posts unseen and retried, and reported, forever.
    const names = await Promise.all(posts.map((p) => chat.username(p.userId).catch(() => p.userId)));
    await this.#allowTools(seen, posts.map((p) => p.userId));
    // Recorded first, so a failing run doesn't send the same posts again.
    session.markSeen(posts.at(-1)!.createAt, posts.map((p) => p.userId));

    console.log(`Thread ${this.#rootId}: ${posts.length} new post(s) from ${[...new Set(names)].join(', ')}`);
    const { lines, images } = await attachments(chat, session, posts, this.#rootId);
    return this.#answer(session, formatPosts(posts, names, lines), images);
  }

  /**
   * The model the first post picks, with a trailing `/model provider/model[:thinking]`, and `posts`
   * with that taken off it. Throws for a model that can't run.
   */
  #pickModel(posts: ThreadPost[]): { model?: ModelChoice; posts: ThreadPost[] } {
    const { agent, options } = this.#context;
    if (!options.pickModel) return { posts };
    const i = posts.findIndex((p) => p.id === this.#firstPostId);
    const picked = i >= 0 ? trailingModel(posts[i]!.message) : undefined;
    if (!picked) return { posts };
    const model = agent.pickModel(picked.ref);
    console.log(`Thread ${this.#rootId}: runs on ${model.provider}/${model.model} (thinking ${model.thinkingLevel})`);
    return { model, posts: posts.with(i, { ...posts[i]!, message: picked.message }) };
  }

  async #runJob(session: ThreadSession, job: ScheduledJob): Promise<RunOutcome['stop']> {
    // No thread fetch: posts are answered before jobs in a run, so their authors are in the session.
    await this.#allowTools(session.seen(), []);
    console.log(`Thread ${this.#rootId}: scheduled job ${job.id} is due`);
    return this.#answer(session, formatJob(job, Date.now()));
  }

  async #runScheduled(run: ScheduledRun): Promise<RunOutcome['stop']> {
    const session = await this.#open(run.model);
    // The owner is an author from now on, as one who posted would be. A createAt of 0 leaves which
    // posts were seen as it was.
    session.markSeen(0, [run.owner.id]);
    await this.#allowTools(session.seen(), [run.owner.id]);
    console.log(`Thread ${this.#rootId}: scheduled "${run.name}" is due`);
    return this.#answer(session, formatScheduled(run.name, run.owner.name, run.prompt, Date.now()));
  }

  /**
   * Sets #allowed for this run: the tools everyone the agent has seen a post from may have it call, so
   * a single post from anyone with fewer tools takes the others away. `userIds` are this run's new
   * posts' authors; the session's recorded ones count too, deleted posts' included, as the agent has
   * seen what they wrote. An author who can no longer be looked up, or isn't in the allowlist, has none.
   * Nor does a run with no authors at all, which no one has asked for.
   */
  async #allowTools(seen: Seen, userIds: Iterable<string>): Promise<void> {
    const { chat, options } = this.#context;
    const { allowedUsers } = options;
    if (!allowedUsers) {
      this.#allowed = () => true;
      return;
    }
    const ids = new Set([...seen.userIds, ...userIds]);
    const names = await Promise.all([...ids].map((id) => chat.username(id).catch(() => undefined)));
    const patterns = names.map((name) => (name === undefined ? undefined : allowedUsers.get(name)));
    // `every` holds for no authors, which would give every tool.
    const known = patterns.length > 0 && patterns.every((may) => may !== undefined);
    this.#allowed = known ? (toolName) => patterns.every((may) => may!(toolName)) : () => false;
  }

  /** Runs the agent on `prompt`, posts its reply, and says how the run ended. */
  async #answer(session: ThreadSession, prompt: string, images: ImageContent[] = []): Promise<RunOutcome['stop']> {
    session.images.startRun();
    const outcome = await session.prompt(prompt, images);
    const reply = replyText(outcome);
    const files = await session.images.takeAttached();
    if (outcome.stop === 'no answer') console.warn(`Thread ${this.#rootId}: the run added no answer`);
    if (reply || files.length) {
      await this.#context.chat.reply(this.#channelId, this.#rootId, reply ?? '', files);
    }
    console.log(`Thread ${this.#rootId}: replied (${reply?.length ?? 0} chars${files.length ? `, ${files.length} image(s)` : ''})`);
    return outcome.stop;
  }

  #scheduleIdle(): void {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      // Scheduled jobs live in the session, so it stays open while it has some.
      if (this.#session?.hasPendingJobs()) return this.#scheduleIdle();
      this.#retire();
    }, this.#context.options.idleMs);
    this.#idleTimer.unref();
  }
}

/** What's posted for how a run ended: its answer, or what went wrong. Nothing, for an empty answer. */
function replyText(outcome: RunOutcome): string | undefined {
  switch (outcome.stop) {
    case 'answered':
      return outcome.text || undefined;
    case 'cut off':
      return outcome.text ? `${outcome.text}\n\n_(Cut off at the output limit.)_` : "Sorry, I couldn't finish: I reached the output limit.";
    case 'failed':
      return `Sorry, I couldn't finish: ${outcome.error}`;
    case 'no answer':
      return "Sorry, I couldn't come up with an answer.";
  }
}
