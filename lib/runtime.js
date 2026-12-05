import { AgyAdapter } from './adapters/agy.js'
import { OrchestratorDispatcher } from './orchestrator/dispatcher.js'
import { SessionRegistry } from './orchestrator/session-registry.js'

export { PROJECT_GUIDANCE_SYSTEM } from './orchestrator/context-injector.js'

export class Runtime {
  constructor(root, spawn) {
    this.dispatcher = new OrchestratorDispatcher(new SessionRegistry(root), [new AgyAdapter(spawn)])
  }

  run(options) {
    return this.dispatcher.runTurn({ ...options, runtimeId: 'agy' })
  }

  inspect(sessionId, workspace) {
    return this.dispatcher.inspect({ runtimeId: 'agy', sessionId, workspace })
  }

  reset(sessionId, workspace) {
    return this.dispatcher.reset({ runtimeId: 'agy', sessionId, workspace })
  }

  release(sessionId) {
    this.dispatcher.release(sessionId)
  }

  close() {
    this.dispatcher.close()
  }
}
