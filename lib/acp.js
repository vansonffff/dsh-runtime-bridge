import { listModels } from './adapters/agy.js'
import { ModelCatalog as SharedModelCatalog } from './orchestrator/model-catalog.js'

export * from './adapters/agy.js'

export class ModelCatalog extends SharedModelCatalog {
  constructor(fetcher = listModels, ttlMs) {
    super(fetcher, ttlMs)
  }
}
