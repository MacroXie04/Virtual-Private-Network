import { getUser } from '../../core/users/lifecycle.js';
import { renderVlessLink } from '../../core/subscriptions/clients.js';
import { ControllerError, exactObject, stringField, operationError } from './contract.js';
import { hasEnrollmentCredentials } from '../authority/state-views.js';
import { dispatchMutation } from './mutations.js';
import { dispatchAccount } from './accounts.js';
import { errorCode } from '../events.js';

export async function dispatch(controller, request) {
  try {
    exactObject(request, ['id', 'op', 'secret', 'sessionId', 'csrf', 'expectedRevision', 'displayName', 'userId', 'status', 'confirmName', 'deviceId', 'exitId', 'url', 'password', 'currentPassword', 'newPassword', 'format'], ['id', 'op']);
    stringField(request.id, { min: 1, max: 64, pattern: /^[A-Za-z0-9-]+$/u });
    const op = stringField(request.op, { min: 3, max: 32, pattern: /^[a-z][a-zA-Z.]+$/u });
    if (op === 'health.status') {
      exactObject(request, ['id', 'op']);
      return await controller.queueMutation(async () => {
        let current = await controller.state();
        const runtimeId = await controller.repository.readPointer('runtime');
        if (
          !controller.ready
          || runtimeId !== current.id
          || hasEnrollmentCredentials(current.state)
        ) {
          const wasReady = controller.ready;
          try {
            current = await controller.recover();
          } catch (error) {
            controller.ready = false;
            await controller.setMaintenance(true).catch(() => {});
            controller.log('readiness', { state: 'maintenance', reason: 'recovery-failed', code: errorCode(error) });
            throw new ControllerError('RUNTIME_UNAVAILABLE', 503);
          }
          if (!wasReady) controller.log('readiness', { state: 'ready', reason: 'recovered' });
          return { status: 'ok', revision: current.state.revision };
        }
        try {
          await controller.runtime.probe({ timeoutMs: 3_000, attemptTimeoutMs: 2_500, intervalMs: 100 });
        } catch (error) {
          controller.ready = false;
          await controller.setMaintenance(true).catch(() => {});
          controller.log('readiness', { state: 'maintenance', reason: 'probe-failed', code: errorCode(error) });
          throw new ControllerError('RUNTIME_UNAVAILABLE', 503);
        }
        // Ready and proven: a marker left behind by an interrupted step must not
        // keep subscriptions closed while every probe passes.
        await controller.setMaintenance(false);
        return { status: 'ok', revision: current.state.revision };
      });
    }
    if (op === 'auth.login') {
      exactObject(request, ['id', 'op', 'secret']);
      return await controller.login(stringField(request.secret, { min: 1, max: 1024 }));
    }
    if (op === 'auth.check') {
      exactObject(request, ['id', 'op', 'sessionId']);
      controller.session(stringField(request.sessionId, { min: 16, max: 512 }));
      return {};
    }
    if (op === 'admin.snapshot') {
      exactObject(request, ['id', 'op', 'sessionId']);
      return await controller.snapshot(stringField(request.sessionId, { min: 16, max: 512 }));
    }
    if (op === 'user.export') {
      exactObject(request, ['id', 'op', 'sessionId', 'userId']);
      controller.session(stringField(request.sessionId, { min: 16, max: 512 }));
      const current = await controller.state();
      const user = getUser(current.state, stringField(request.userId, { min: 3, max: 64 }));
      if (user.status !== 'active') throw new ControllerError('USER_NOT_FOUND', 404);
      return { vlessLink: renderVlessLink(current.state, user.id) };
    }
    // The end-user realm never enters the administrator replay or session path.
    if (op.startsWith('account.')) return await dispatchAccount(controller, request);

    return await controller.queueMutation(() => dispatchMutation(controller, request), { bounded: true });
  } catch (error) {
    throw operationError(error);
  }
}
