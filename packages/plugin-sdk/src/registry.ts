import type { DomainEvent } from '@racket-club/core';
import { PluginDefinitionError, satisfiesCore } from './define';
import type {
  FilterMap,
  FilterName,
  PluginContext,
  PluginDefinition,
  UiComponent,
  UiSlot,
} from './types';

/**
 * How long a claimed hook may run before another delivery can take it over. Longer than the
 * worker Lambda's timeout (30 s), so a live run is never taken over; shorter than the queue's
 * visibility timeout (180 s), so the redelivery after a crash finds the lease expired.
 */
export const HOOK_LEASE_MS = 60_000;

/** `claimed`: run the hook. `done`: it already ran. `in-progress`: another run holds a live lease. */
export type Claim = 'claimed' | 'done' | 'in-progress';

/**
 * Records which (plugin, event id) pairs were handled, so a retried event runs each hook to
 * completion once. A claim is a lease: if the run dies without `complete` or `release`
 * (a Lambda timeout or crash), the lease expires and the next delivery can claim it again.
 */
export interface IdempotencyStore {
  /** Take the key if it is unclaimed or its `in-progress` lease has expired. */
  claim(key: string): Promise<Claim>;
  /** The hook returned: every later delivery skips it. */
  complete(key: string): Promise<void>;
  /** The hook threw: give the claim back so the next delivery runs it again. */
  release(key: string): Promise<void>;
}

export type ContextFactory = (plugin: PluginDefinition<unknown>) => PluginContext<unknown>;

/**
 * A hook that hasn't run to completion yet, so the event must be delivered again: it threw,
 * or another delivery holds its lease (that run may still die, so this one can't be dropped).
 */
export type HookFailure =
  | { kind: 'threw'; pluginId: string; eventId: string; error: unknown }
  | { kind: 'in-progress'; pluginId: string; eventId: string };

// biome-ignore lint/suspicious/noExplicitAny: plugins carry their own settings types
type AnyPlugin = PluginDefinition<any>;

/**
 * Holds the plugins compiled into this deployment and which ones the coach has switched on.
 * Installed-but-inactive plugins contribute nothing: no hooks, filters, slots or theme.
 */
export class PluginRegistry {
  private readonly plugins = new Map<string, AnyPlugin>();
  private readonly active = new Set<string>();

  constructor(plugins: AnyPlugin[], coreVersion: string) {
    for (const p of plugins) {
      if (this.plugins.has(p.id)) throw new PluginDefinitionError(p.id, 'installed twice');
      if (!satisfiesCore(p.requiresCore, coreVersion)) {
        throw new PluginDefinitionError(
          p.id,
          `requires core ${p.requiresCore}, but this is core ${coreVersion}`,
        );
      }
      this.plugins.set(p.id, p);
    }
    for (const p of plugins) {
      for (const dep of p.dependsOn ?? []) {
        if (!this.plugins.has(dep))
          throw new PluginDefinitionError(p.id, `depends on missing plugin "${dep}"`);
      }
    }
  }

  installed(): AnyPlugin[] {
    return [...this.plugins.values()];
  }

  isActive(id: string): boolean {
    return this.active.has(id);
  }

  activate(id: string): void {
    const p = this.require(id);
    for (const dep of p.dependsOn ?? []) {
      if (!this.active.has(dep)) throw new PluginDefinitionError(id, `activate "${dep}" first`);
    }
    this.active.add(id);
  }

  deactivate(id: string): void {
    this.require(id);
    const dependents = this.activePlugins().filter((p) => p.dependsOn?.includes(id));
    if (dependents.length > 0) {
      throw new PluginDefinitionError(
        id,
        `still needed by ${dependents.map((p) => p.id).join(', ')}`,
      );
    }
    this.active.delete(id);
  }

  activePlugins(): AnyPlugin[] {
    return this.installed().filter((p) => this.active.has(p.id));
  }

  /**
   * Run every active plugin's hook for an event. A failing hook is reported, never thrown,
   * so it can't fail the student's booking. Each (plugin, event) pair runs to completion once:
   * a failed hook gives its claim back, and a crashed one's lease expires, so the queue's next
   * delivery retries just that hook.
   */
  async dispatch(
    event: DomainEvent,
    makeContext: ContextFactory,
    idempotency: IdempotencyStore,
  ): Promise<HookFailure[]> {
    const failures: HookFailure[] = [];
    for (const plugin of this.activePlugins()) {
      const handler = ((plugin.hooks as Record<string, unknown> | undefined)?.[event.name] ??
        (plugin.on as Record<string, unknown> | undefined)?.[event.name]) as
        | ((e: DomainEvent, c: PluginContext<unknown>) => Promise<void>)
        | undefined;
      if (!handler) continue;
      const key = `${plugin.id}#${event.id}`;
      const claim = await idempotency.claim(key);
      if (claim === 'done') continue;
      if (claim === 'in-progress') {
        failures.push({ kind: 'in-progress', pluginId: plugin.id, eventId: event.id });
        continue;
      }
      try {
        await handler(event, makeContext(plugin));
      } catch (error) {
        failures.push({ kind: 'threw', pluginId: plugin.id, eventId: event.id, error });
        await idempotency.release(key);
        continue;
      }
      await idempotency.complete(key);
    }
    return failures;
  }

  /**
   * Pass a value through every active plugin's filter, lowest priority first. A filter that
   * throws is logged and skipped (the value goes on unchanged by it), so one broken plugin
   * can't fail the request.
   */
  applyFilters<K extends FilterName>(
    name: K,
    value: FilterMap[K],
    makeContext: ContextFactory,
  ): FilterMap[K] {
    const regs = this.activePlugins()
      .map((p) => ({ p, reg: p.filters?.[name] }))
      .filter((x): x is { p: AnyPlugin; reg: NonNullable<typeof x.reg> } => x.reg !== undefined)
      .sort((a, b) => (a.reg.priority ?? 10) - (b.reg.priority ?? 10));
    return regs.reduce((acc, { p, reg }) => {
      const ctx = makeContext(p);
      try {
        return (reg.apply as (v: FilterMap[K], c: PluginContext<unknown>) => FilterMap[K])(
          acc,
          ctx,
        );
      } catch (error) {
        ctx.log.error('filter failed; skipped', {
          filter: name,
          error: error instanceof Error ? error.message : String(error),
        });
        return acc;
      }
    }, value);
  }

  /** Components that active plugins put into a named UI slot. */
  slot(
    name: UiSlot,
    area: 'student' | 'admin',
  ): Array<{ pluginId: string; component: UiComponent }> {
    return this.activePlugins().flatMap((p) => {
      const component = p.ui?.[area]?.slots?.[name];
      return component ? [{ pluginId: p.id, component }] : [];
    });
  }

  /** Installed plugins that are themes (a theme is usable once its plugin is active). */
  themes(): AnyPlugin[] {
    return this.activePlugins().filter((p) => p.theme !== undefined);
  }

  private require(id: string): AnyPlugin {
    const p = this.plugins.get(id);
    if (!p) throw new PluginDefinitionError(id, 'not installed');
    return p;
  }
}
