// Runs in Electron's main process so closing the window or switching to Cloud
// does not remove protection from work still executing on this Mac.
class AutomaticWake {
  constructor({ powerSaveBlocker, readActivity, intervalMs = 2000, schedule = setTimeout, cancel = clearTimeout }) {
    this.power = powerSaveBlocker;
    this.readActivity = readActivity;
    this.intervalMs = intervalMs;
    this.schedule = schedule;
    this.cancel = cancel;
    this.generation = 0;
    this.blocker = null;
    this.timer = null;
  }

  isActive() {
    return this.blocker !== null && this.power.isStarted(this.blocker);
  }

  setBusy(busy) {
    if (busy && !this.isActive()) this.blocker = this.power.start('prevent-app-suspension');
    else if (!busy && this.blocker !== null) {
      this.power.stop(this.blocker);
      this.blocker = null;
    }
  }

  start() {
    this.stop();
    const generation = ++this.generation;
    this.setBusy(true); // Protect engine startup until its first activity sample.
    void this.poll(generation);
  }

  async poll(generation) {
    if (generation !== this.generation) return;
    let busy = true;
    try {
      const activity = await this.readActivity();
      const counts = [activity.activeRuns, activity.activeTasks];
      if (counts.every(count => Number.isSafeInteger(count) && count >= 0)) busy = counts.some(count => count > 0);
    } catch { /* Unknown activity must not let a running agent sleep. */ }
    if (generation !== this.generation) return;
    this.setBusy(busy);
    // Schedule after completion: a slow engine cannot accumulate overlapping polls.
    this.timer = this.schedule(() => {
      if (generation !== this.generation) return;
      this.timer = null;
      void this.poll(generation);
    }, this.intervalMs);
    this.timer?.unref?.();
  }

  stop() {
    ++this.generation;
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    this.setBusy(false);
  }
}

module.exports = { AutomaticWake };
