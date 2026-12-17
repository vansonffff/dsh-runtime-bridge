/**
 * Browser-side Typert Remote contribution for `runtimeBridge`.
 *
 * 与 `typert.host.js` 保持同一份方法表；客户端 bundle 把它（等价的 descriptor
 * 数组）交给 `ctx.remote.$mount(...)` 之后才能访问 `ctx.remote.runtimeBridge`。
 */
export const RUNTIME_BRIDGE_PACKAGE = 'dsh-runtime-bridge'
export const RUNTIME_BRIDGE_NAMESPACE = 'runtimeBridge'
export const RUNTIME_BRIDGE_INVOCATIONS = [
  { method: 'quota', implementation: 'remoteQuota', parameters: [{ name: 'runtimeId' }, { name: 'forceRefresh' }] },
  { method: 'sessionState', implementation: 'remoteSessionState', parameters: [{ name: 'sessionId' }] },
]

export function buildRuntimeBridgeClientDescriptors() {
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
        create: () => ({ mode: 'strict', parse: value => value }),
      },
    })),
    cancellation: { parameter: 'signal' },
    result: {
      mode: 'strict',
      typeSymbol: `${RUNTIME_BRIDGE_PACKAGE}#${RUNTIME_BRIDGE_NAMESPACE}/${invocation.method}:result`,
      create: () => ({ mode: 'strict', parse: value => value }),
    },
  }))
}

export const TYPERT_REMOTE = {
  package: RUNTIME_BRIDGE_PACKAGE,
  descriptors: buildRuntimeBridgeClientDescriptors(),
}

export default TYPERT_REMOTE
