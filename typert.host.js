/**
 * Host face of the `runtimeBridge` Typert Remote.
 *
 * `./typert` 由 dsh-typert-loader 发现：Loader 入口挂载时调用
 * `ctx.typert.register(TYPERT)`，卸载时撤回。服务端方法名由 descriptor 的
 * `implementation` 指向 `RuntimeBridgeRemoteService` 上的 `remoteQuota` /
 * `remoteSessionState`（参数必须是纯标识符，返回值是裸业务值）。
 */
import { z } from 'zod'

export const RUNTIME_BRIDGE_PACKAGE = 'dsh-runtime-bridge'
export const RUNTIME_BRIDGE_NAMESPACE = 'runtimeBridge'
export const RUNTIME_BRIDGE_INVOCATIONS = [
  { method: 'quota', implementation: 'remoteQuota', parameters: [{ name: 'runtimeId' }, { name: 'forceRefresh' }] },
  { method: 'sessionState', implementation: 'remoteSessionState', parameters: [{ name: 'sessionId' }] },
]

export function buildRuntimeBridgeDescriptors() {
  return RUNTIME_BRIDGE_INVOCATIONS.map(invocation => ({
    id: `${RUNTIME_BRIDGE_PACKAGE}#${RUNTIME_BRIDGE_NAMESPACE}/${invocation.method}`,
    service: RUNTIME_BRIDGE_NAMESPACE,
    namespace: RUNTIME_BRIDGE_NAMESPACE,
    method: invocation.method,
    implementation: invocation.implementation,
    invocation: { kind: 'direct' },
    parameters: invocation.parameters.map(parameter => ({
      name: parameter.name,
      wire: parameter.name,
      source: 'json',
      acceptsUndefined: false,
      codec: {
        mode: 'strict',
        typeSymbol: `${RUNTIME_BRIDGE_PACKAGE}#${RUNTIME_BRIDGE_NAMESPACE}/${invocation.method}:${parameter.name}`,
        create: () => z.unknown(),
      },
    })),
    cancellation: { parameter: 'signal' },
    result: {
      mode: 'strict',
      typeSymbol: `${RUNTIME_BRIDGE_PACKAGE}#${RUNTIME_BRIDGE_NAMESPACE}/${invocation.method}:result`,
      create: () => z.unknown(),
    },
  }))
}

export const TYPERT = {
  package: RUNTIME_BRIDGE_PACKAGE,
  face: 'host',
  schemas: [],
  invocations: buildRuntimeBridgeDescriptors(),
  model: { services: [], events: [], objects: [] },
}

export default TYPERT
