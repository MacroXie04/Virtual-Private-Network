import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { buildRuntimeHealth } from '../../core/server/render.js';
import { assertSupportedDataDirectory } from '../../state/bootstrap/recovery.js';
import { ControllerError } from '../requests/contract.js';
import { hasEnrollmentCredentials, nextState } from './state-views.js';

/** The audit trail is non-fatal, but a failure to write it must be visible. */
function audit(controller, record) {
  return controller.appendAudit(record).catch(() => {
    controller.log('audit-append-failed', { operation: record.operation });
  });
}

/** Counters restart with sing-box, so fold the final deltas before every restart. */
async function restartRuntime(controller) {
  await controller.sampleUsage?.();
  await controller.runtime.restart();
  await controller.usage?.markRestarted();
}

export async function recover(controller) {
  await assertSupportedDataDirectory(controller.dataDir);
  const current = await controller.repository.readCurrent();
  if (!current) throw new ControllerError('NOT_INITIALIZED', 503);
  const runtimeId = await controller.repository.readPointer('runtime');
  if (runtimeId && runtimeId !== current.id) {
    await controller.repository.assertSupportedRevisionSchema(runtimeId);
  }
  controller.ready = false;
  await controller.setMaintenance(true);
  await controller.repository.activateRuntime(current.id);
  try {
    await controller.validateConfig(path.join(current.path, 'sing-box.json'));
    controller.runtime.health = buildRuntimeHealth(current.state);
    await restartRuntime(controller);
    await controller.runtime.probe();
    return await controller.retireBootstrapCredentials(current);
  } catch {
    controller.ready = false;
    await controller.setMaintenance(true).catch(() => {});
    throw new ControllerError('RUNTIME_UNAVAILABLE', 503);
  }
}

export async function retireBootstrapCredentials(controller, current = null) {
  let authoritative = current ?? await controller.repository.readCurrent();
  if (!authoritative) throw new ControllerError('NOT_INITIALIZED', 503);
  const credentialsPresent = hasEnrollmentCredentials(authoritative.state);
  if (credentialsPresent) {
    const timestamp = controller.timestamp();
    const scrubbed = nextState(authoritative.state, {
      tailscale: {
        ...authoritative.state.tailscale,
        authKey: null,
        apiKey: null,
        ...(authoritative.state.tailscale.extraExits ? {
          extraExits: authoritative.state.tailscale.extraExits.map((exit) => ({ ...exit, authKey: null })),
        } : {}),
      },
    }, timestamp < authoritative.state.updatedAt ? authoritative.state.updatedAt : timestamp);
    await controller.transact(scrubbed, {
      operation: 'credentials.scrub',
      publishReady: false,
    });
    authoritative = await controller.repository.readCurrent();
  }

  // If the process stopped after committing the scrub but before deleting
  // its predecessor, the manifest makes cleanup safely retryable. Revision
  // deletion first atomically quarantines a whole directory, so an
  // interruption can never expose a partially deleted normal revision.
  // Scan independently of the current operation label. This both repairs
  // state produced by older releases and prevents a later degraded repair
  // from obscuring an interrupted cleanup behind a new current revision.
  const revisions = await controller.repository.listRevisions();
  for (const revision of revisions) {
    if (revision.id === authoritative.id) continue;
    const obsolete = await controller.repository.readRevision(revision.id);
    if (hasEnrollmentCredentials(obsolete.state)) {
      const removed = await controller.repository.removeRevision(revision.id);
      if (!removed) throw new Error('credential-bearing revision remained protected');
    }
  }
  await controller.setMaintenance(false);
  controller.ready = true;
  return authoritative;
}

export async function transact(controller, candidateState, {
  operation,
  userId = null,
  restart = true,
  publishReady = true,
  allowUnreadyRemoval = false,
}) {
  const previous = await controller.state();
  if (candidateState.revision !== previous.state.revision + 1) {
    throw new ControllerError('STALE_REVISION', 409);
  }
  // Adding an identity writes a temporary enrollment credential. Close
  // publication before that write, including configuration-check failures
  // whose candidate cleanup could itself fail and need recovery to retry.
  if (hasEnrollmentCredentials(candidateState)) {
    controller.ready = false;
    await controller.setMaintenance(true);
  }
  const candidate = await controller.repository.createRevision(candidateState, { operation });
  let mustRestart;
  try {
    await controller.validateConfig(path.join(candidate.path, 'sing-box.json'));
    // The restart hint holds only while the rendered data plane is unchanged; a
    // revision inherited from an older release may differ (for example by gaining
    // the stats block), and sing-box must then run what the runtime pointer names.
    // Both reads stay inside this guard so a failure removes the candidate.
    const [previousConfig, candidateConfig] = await Promise.all([
      readFile(path.join(previous.path, 'sing-box.json')),
      readFile(path.join(candidate.path, 'sing-box.json')),
    ]);
    mustRestart = restart || !previousConfig.equals(candidateConfig);
    await controller.setMaintenance(true);
  } catch {
    await controller.repository.removeRevision?.(candidate.id).catch(() => {});
    await audit(controller, {
      operation,
      revision: previous.state.revision,
      userId,
      outcome: 'rejected',
    });
    controller.log('transaction', { operation, outcome: 'rejected' });
    throw new ControllerError('CANDIDATE_REJECTED', 503);
  }
  controller.ready = false;
  try {
    await controller.repository.activateRuntime(candidate.id);
    controller.runtime.health = buildRuntimeHealth(candidateState);
    if (mustRestart) await restartRuntime(controller);
    let routedReady = true;
    try {
      await controller.runtime.probe();
    } catch (error) {
      if (!allowUnreadyRemoval || operation !== 'exit.remove') throw error;
      routedReady = false;
    }
    await controller.repository.activateCurrent(candidate.id);
    if (publishReady && routedReady) {
      await controller.setMaintenance(false);
      controller.ready = true;
    } else {
      controller.ready = false;
    }
    await audit(controller, { operation, revision: candidateState.revision, userId });
    if (!routedReady) controller.log('readiness', { state: 'maintenance', reason: 'exit-removed-unready' });
    return { ...candidate, routedReady };
  } catch {
    let rollbackHealthy = false;
    try {
      await controller.repository.activateCurrent(previous.id);
      await controller.repository.activateRuntime(previous.id);
      controller.runtime.health = buildRuntimeHealth(previous.state);
      if (mustRestart) await restartRuntime(controller);
      await controller.runtime.probe();
      rollbackHealthy = true;
    } catch {
      rollbackHealthy = false;
    }
    if (rollbackHealthy && publishReady) {
      try {
        await controller.setMaintenance(false);
      } catch {
        rollbackHealthy = false;
      }
    }
    controller.ready = rollbackHealthy && publishReady;
    await controller.repository.removeRevision?.(candidate.id).catch(() => {});
    const outcome = rollbackHealthy ? 'rolled-back' : 'rollback-failed';
    await audit(controller, { operation, revision: previous.state.revision, userId, outcome });
    controller.log('transaction', { operation, outcome, ready: controller.ready });
    throw new ControllerError(rollbackHealthy ? 'ROLLED_BACK' : 'ROLLBACK_FAILED', 503);
  }
}
