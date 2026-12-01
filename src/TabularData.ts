/**
 * Epicurrents tab data resource.
 * @package    epicurrents/tab-module
 * @copyright  2025 Sampsa Lohi
 * @license    Apache-2.0
 */

import { GenericDocumentResource } from '@epicurrents/core'
import type {
    AnnotationLabel,
    DataResource,
    DeepPartial,
    StudyContext,
} from '@epicurrents/core/types'
import type {
    TabularDataResource,
    TabularDataService,
    TabularDataTable,
} from '#types'
import TabDataService from '#service/TabDataService'
import TabDataTable from '#components/TabDataTable'
import { Log } from 'scoped-event-log'

const SCOPE = 'TabularData'
/**
 * Tabular data resource. This class exposes methods for accessing the descriptions and the data in the resource.
 */
export default class TabularData extends GenericDocumentResource implements TabularDataResource {

    protected _activeTable: TabularDataTable | null = null
    /** Gives the worker the service runs on, asked for only when the resource loads. */
    protected _getWorker: (() => Worker | null) | null
    /** Were the labels changed while there was no service to send them to; sent once the resource has loaded. */
    protected _labelsPending = false
    /** The load in flight, which a second caller joins rather than starting another. Resolves true on success. */
    protected _loading: Promise<boolean> | null = null
    /** The value of `_loadGeneration` the load in `_loading` started under; a superseded load is not joined. */
    protected _loadingGeneration = 0
    protected _monitorActiveTable = true
    /** Preliminary number of tables before loading the actual data. */
    protected _numTables = 0
    protected _service: TabularDataService | null = null
    protected _subcontexts: Map<string, DataResource> = new Map()
    protected _tables: TabularDataTable[] = []

    /**
     * Create a new tabular data resource. It starts no worker: the service is created, and the worker set up with the
     * study's tables, when the resource loads.
     * @param name - Resource name; this will be displayed in the UI.
     * @param source - Data source as a study context; absent for a listed resource until its study is read.
     * @param getWorker - Gives the worker to use for data operations when the resource loads.
     */
    constructor (name: string, source?: StudyContext, getWorker?: () => Worker | null) {
        super(name, 'tab', 'tab', source)
        this._getWorker = getWorker ?? null
        if (source) {
            this._readSource(source)
        }
        // Load a resource activated before it has loaded. One with no study to read has nothing to load.
        this.addEventListener(TabularData.EVENTS.ACTIVATE, () => {
            if (!this._source && !this.isListed) {
                return
            }
            // A listener returns nothing, so the load reports its own outcome through the resource
            // state and the promise is dropped deliberately rather than by omission.
            void this.load()
        }, this.id)
        // Send updated labels to the service. A change made before the resource has loaded is held and sent when the
        // load succeeds.
        this.onPropertyChange('labels', (value) => {
            if (!this._service) {
                this._labelsPending = true
                return
            }
            this._saveLabels(value as AnnotationLabel[])
        }, this.id)
    }

    get activeTable () {
        return this._activeTable
    }
    set activeTable (value: TabularDataTable | null) {
        // Don't trigger event monitors.
        this._monitorActiveTable = false
        if (this._activeTable) {
            this._activeTable.isActive = false
        }
        if (value) {
            // This change should trigger a property change event via isActive monitoring.
            value.isActive = true
        }
        this._setPropertyValue('activeTable', value)
        this._monitorActiveTable = true
    }

    get content (): Promise<TabularDataTable[]> {
        // The tables are already here: the worker setup loads them and the resource keeps them, so
        // there is nothing left to fetch. The property is a promise because the document interface
        // declares it as one, and it has to settle — a consumer awaits it with nothing to time out.
        return Promise.resolve(this._tables)
    }

    get numTables () {
        return this._tables.filter(table => table.sections.length > 0 && !table.isMetadata).length || this._numTables
    }

    get subcontexts () {
        return this._subcontexts
    }
    set subcontexts (value: Map<string, DataResource>) {
        this._setPropertyValue('subcontexts', value)
        // Synchronize child resources.
        let anyChange = false
        const newChildResources = [] as DataResource[]
        for (const [, resource] of value) {
            newChildResources.push(resource)
            if (!this._childResources.find(r => r.id === resource.id)) {
                anyChange = true
            }
        }
        if (anyChange) {
            this.childResources = newChildResources
        }
    }

    get tables () {
        return this._tables
    }
    set tables (value: TabularDataTable[]) {
        if (!Array.isArray(value)) {
            return
        }
        for (const table of this._tables) {
            table.removeAllEventListeners(this.id)
        }
        this._tables.length = 0
        // Do this via addTables to ensure event monitoring is set up.
        this.addTables(...value)
    }

    /**
     * Close the `INITIAL_SETUP` a superseded load opened, so a listener pairing the two phases is not left waiting for
     * an 'after' that never comes. A failed setup closes it the same way; the phase says the setup is over, not that
     * it succeeded. A destroyed resource has removed its listeners and dropped its event bus, so nothing is dispatched
     * on one.
     */
    protected _endSupersededSetup () {
        if ((this._state as string) !== 'destroyed') {
            this.dispatchEvent(TabularData.EVENTS.INITIAL_SETUP, 'after')
        }
    }

    /**
     * Start loading the study data from `source`, or join the load already in flight. The setup commission is what
     * loads the data, and a second one would build the tables of the first reply a second time. It would also replace
     * the setup waiter list, leaving everything that joined the first load waiting on a list nothing notifies. A load
     * superseded by an unload is not joined: it takes nothing from the worker's reply, so the caller starts its own.
     * @param source - The study source to set the worker up for.
     * @returns Promise resolving true once the data is in; false leaves the reason in `_errorReason`.
     */
    protected async _joinStudyDataLoad (source: StudyContext) {
        if (this._loading && this._loadingGeneration === this._loadGeneration) {
            Log.debug(`Study data is already loading, joining the load in progress.`, SCOPE)
            return this._loading
        }
        const run = this._loadStudyData(source)
        this._loading = run
        this._loadingGeneration = this._loadGeneration
        try {
            return await run
        } finally {
            if (this._loading === run) {
                this._loading = null
            }
        }
    }

    /**
     * Create the service and set the worker up with the study in `_source`, which loads the tables. A listed resource
     * also takes its preliminary table count from the study its listing read.
     */
    protected async _load () {
        if (!this._source) {
            Log.error(`Cannot load the tab data resource ${this.name}; it has no source study.`, SCOPE)
            this._errorReason = 'Resource has no study.'
            return false
        }
        if (!this._numTables) {
            this._readSource(this._source)
        }
        return this._joinStudyDataLoad(this._source)
    }

    /**
     * Commission the worker for `source` and build the resource from its reply. A resource unloaded or destroyed while
     * the worker or a subcontext module answers takes nothing from the reply: the subcontexts built for it are
     * destroyed, a service created for the load is shut down, and the state is left to whatever superseded the load.
     * @param source - The study source to set the worker up for.
     * @returns Promise resolving true once the data is in; false leaves the reason in `_errorReason`.
     */
    protected async _loadStudyData (source: StudyContext) {
        // Read before the first await; every await below is followed by a check against it.
        const generation = this._loadGeneration
        const held = this._service
        const service = this._requireService()
        if (!service) {
            Log.error(`Cannot load the data of ${this.name}; there is no file worker for it.`, SCOPE)
            this._errorReason = 'No file worker.'
            return false
        }
        const created = held ? null : service
        this.dispatchEvent(TabularData.EVENTS.INITIAL_SETUP, 'before')
        const response = await service.setupWorker(source)
        if (this._isLoadSuperseded(generation)) {
            this._releaseSupersededService(created)
            this._endSupersededSetup()
            return false
        }
        // Worker setup loads all the necessary data.
        if (!response.success) {
            this._errorReason = response.message || 'Failed to prepare worker.'
            // A service created for a load that failed would keep its worker running for nothing: a retry creates
            // its own.
            if (created && this._service === created) {
                this._releaseService()
            }
            this.dispatchEvent(TabularData.EVENTS.INITIAL_SETUP, 'after')
            return false
        }
        const tables = response.tables.map((template, i) => new TabDataTable(
            template.name || `${this.name}-table-${this._tables.length + i + 1}`,
            template.configuration,
            template.label,
            template.sections,
            template.isMetadata,
        ))
        // Through `addTables` rather than into the array: that method is what registers the
        // active-state monitor on each table, without which activating one of them neither
        // deactivates the others nor reaches `activeTable`.
        this.addTables(...tables)
        if (response.studies) {
            const loaded = [] as DataResource[]
            for (const [modality, studies] of Object.entries(response.studies)) {
                Log.debug(`Loading ${studies.length} subcontext(s) for modality '${modality}'.`, SCOPE)
                const templates = studies.map(study => this.loadSubcontextFromTemplate(study))
                const resources = await Promise.all(templates)
                // A template whose module is not registered resolves null, and one that resolved
                // a resource without an id cannot be keyed into the subcontext map.
                loaded.push(...resources.filter(resource => resource?.id) as DataResource[])
                if (this._isLoadSuperseded(generation)) {
                    // Nothing else holds these yet, so they are destroyed here or never.
                    for (const orphan of loaded) {
                        if (orphan.state !== 'destroyed') {
                            void orphan.destroy()
                        }
                    }
                    this._releaseSupersededService(created)
                    this._endSupersededSetup()
                    return false
                }
            }
            this.addSubcontexts(...loaded.map(s => [s.id, s] as [string, DataResource]))
            // Notify about the subcontext change. A resource still loading announces it when it becomes ready.
            if (this._state === 'ready') {
                this.dispatchPropertyChangeEvent('state', 'ready', 'ready')
            }
        }
        if (this._labelsPending) {
            this._labelsPending = false
            this._saveLabels(this._labels)
        }
        this.dispatchEvent(TabularData.EVENTS.INITIAL_SETUP, 'after')
        return true
    }

    /**
     * Read the preliminary table count from *source*'s metadata.
     */
    protected _readSource (source: StudyContext) {
        const meta = source.meta as Partial<TabularDataResource> | undefined
        if (meta?.numTables) {
            this._numTables = meta.numTables
        }
    }

    /**
     * Let go of whatever service the failed attempt left, so the retry's load creates its own.
     */
    protected async _releaseFailedLoad (): Promise<void> {
        await super._releaseFailedLoad()
        this._releaseService()
    }

    /**
     * Shut down the service and drop it. The shutdown is not awaited: it waits on an answer from the worker, which a
     * worker that failed or is being terminated may never give, and nothing here depends on it.
     */
    protected _releaseService () {
        const service = this._service
        if (!service) {
            return
        }
        this._service = null
        Promise.resolve(service.destroy()).catch((reason: unknown) => {
            Log.warn(`Shutting down the tab data worker of ${this.name} failed: ${String(reason)}`, SCOPE)
        })
    }

    /**
     * Shut down the service a superseded load created, so its worker does not outlive a load that set nothing up. A
     * service the resource no longer holds has been released by whatever superseded the load, and one a later load
     * has taken up is that load's to keep.
     * @param created - The service the superseded load created; null when it used one the resource already had.
     */
    protected _releaseSupersededService (created: TabularDataService | null) {
        if (
            !created || this._service !== created || this._loadRun || this._state === 'ready'
            || (this._loading && this._loadingGeneration === this._loadGeneration)
        ) {
            return
        }
        this._service = null
        Promise.resolve(created.destroy()).catch((reason: unknown) => {
            Log.warn(`Shutting down the tab data worker of a superseded load failed: ${String(reason)}`, SCOPE)
        })
    }

    /**
     * The service, created from the worker getter on first use; null when there is no worker to create it with.
     */
    protected _requireService () {
        if (!this._service) {
            const worker = this._getWorker?.() ?? null
            if (worker) {
                this._service = new TabDataService(worker)
            }
        }
        return this._service
    }

    /**
     * Send `labels` to the service. A label change has no caller to report to, so the rejection is handled here; left
     * alone it is an unhandled rejection in an event handler, which no consumer can catch.
     */
    protected _saveLabels (labels: AnnotationLabel[]) {
        this._service?.saveAnnotations({
            events: [],
            id: this.datasetId || this.name,
            labels,
        }).catch((reason: unknown) => {
            Log.error(`Saving the updated labels failed: ${String(reason)}`, SCOPE)
        })
    }

    addSubcontexts (...resources: [string, DataResource][]) {
        const newResources = resources.filter(([id, resource]) => {
            if (this._subcontexts.has(id)) {
                Log.debug(`Subcontext with key '${id}' already exists. Skipping addition.`, SCOPE)
                return false
            }
            if (this._childResources.find(r => r.id === resource.id)) {
                Log.debug(`Child resource with ID '${resource.id}' already exists. Skipping addition.`, SCOPE)
                return false
            }
            return true
        })
        const newSubcontexts = new Map(this._subcontexts)
        for (const [id, resource] of newResources) {
            newSubcontexts.set(id, resource)
        }
        this.childResources = [...this._childResources, ...newResources.map(([, r]) => r)]
        this.subcontexts = newSubcontexts
    }

    addTables (...tables: TabularDataTable[]) {
        // Monitor new tables for changes in active state.
        for (const table of tables) {
            table.onPropertyChange('isActive', (newValue) => {
                if (!this._monitorActiveTable) {
                    return
                }
                if (newValue) {
                    // Deactivate the other tables of the resource, not just the ones added in the
                    // same call: a table from an earlier call would otherwise stay active beside
                    // this one, and two active tables is a state the setter cannot produce.
                    for (const otherTable of this._tables) {
                        if (otherTable !== table) {
                            otherTable.isActive = false
                        }
                    }
                    // The table itself, not the new value of its `isActive` property, which is the
                    // boolean this handler was called with.
                    this._setPropertyValue('activeTable', table)
                } else if (this._activeTable?.id === table.id) {
                    this._setPropertyValue('activeTable', null)
                }
            }, this.id)
        }
        this._setPropertyValue('tables', [...this._tables, ...tables])
    }

    destroy () {
        // The service and its worker are the resource's own, which the base class does not know of. A load still
        // running is superseded by `super`, which nothing here awaits ahead of, and closes its setup without
        // dispatching on the destroyed resource.
        this._getWorker = null
        this._loading = null
        this._releaseService()
        super.destroy()
    }

    getMainProperties () {
        const props = super.getMainProperties()
        if (this._state !== 'ready') {
            return props
        }
        // The contract of the map: each key is the message to translate and its value carries the
        // parameters that interpolate into it. Keying by the count instead leaves the number to be
        // rendered by itself, and makes two properties counting the same thing collide into one.
        if (this.numTables) {
            props.set('{n} tables', { n: this.numTables })
        }
        if (this._subcontexts.size) {
            props.set('{n} studies', { n: this._subcontexts.size })
        }
        return props
    }

    async loadStudyData (source: StudyContext | null = this._source) {
        if (!source) {
            Log.error(`Cannot load the data of ${this.name}; it has no source study.`, SCOPE)
            return
        }
        const generation = this._loadGeneration
        const loaded = await this._joinStudyDataLoad(source)
        // The outcome is reported through the resource state. A load run by `load` has its state set there; one
        // asked for directly is failed here, carrying the reason the load gave. A superseded load is no failure.
        const state = this._state as string
        if (
            !loaded && !this._isLoadSuperseded(generation)
            && state !== 'loading' && state !== 'error' && state !== 'destroyed'
        ) {
            this.state = 'error'
        }
    }

    loadSubcontextFromTemplate (template: DeepPartial<DataResource>): Promise<DataResource | null> {
        if (!window.__EPICURRENTS__?.RUNTIME?.MODULES) {
            Log.error(`Epicurrents runtime study modules are not available.`, SCOPE)
            return Promise.resolve(null)
        }
        const module = window.__EPICURRENTS__.RUNTIME.MODULES.get(template.modality as string)
        if (!module) {
            Log.warn(
                `Cannot load subcontext; study module for modality '${template.modality}' is not available.`, SCOPE
            )
            return Promise.resolve(null)
        }
        const resource = module.getResourceFromSerialized?.(template)
        return Promise.resolve(resource || null)
    }

    prepare (): Promise<boolean> {
        // Ready means the tables are in, so preparing is loading.
        return this.load()
    }

    removeSubcontexts (...resources: (string | DataResource)[]) {
        const removed = [] as DataResource[]
        const newSubcontexts = new Map<string, DataResource>()
        subcontext_loop:
        for (const [key, subctx] of this._subcontexts) {
            for (const s of resources) {
                if (typeof s === 'string' && s === key) {
                    removed.push(subctx)
                    continue subcontext_loop
                } else if (typeof s !== 'string' && s.id === subctx.id) {
                    removed.push(subctx)
                    continue subcontext_loop
                }
            }
            newSubcontexts.set(key, subctx)
        }
        // Only the resources actually removed are dropped from the child list. Rebuilding that list
        // from the remaining subcontexts instead discards every child this resource did not add as
        // a subcontext itself, which is not what removing one of them asks for.
        this.childResources = this._childResources.filter(r => !removed.find(gone => gone.id === r.id))
        this.subcontexts = newSubcontexts
    }

    removeTables (...tables: (number | string | TabularDataTable)[]) {
        const newTables = []
        table_loop:
        for (let i = 0; i < this._tables.length; i++) {
            const table = this._tables[i]
            for (const t of tables) {
                if (
                    typeof t === 'number' && t === i ||
                    typeof t === 'string' && t === table.id ||
                    typeof t === 'object' && t !== null && t.id === table.id
                ) {
                    continue table_loop
                }
            }
            newTables.push(table)
        }
        this.tables = newTables
    }

    saveAnnotationsToDataset () {
        if (!this._service) {
            return Promise.reject(new Error('The resource has not loaded.'))
        }
        return this._service.saveAnnotations({
            events: [],
            id: this.id,
            labels: this.labels,
        })
    }

    setActiveSubcontext (contextKey: string | null) {
        if (contextKey === null) {
            this._activeChildResource = null
            return
        }
        const resource = this._subcontexts.get(contextKey)
        if (!resource) {
            Log.error(`Cannot set active subcontext; no subcontext with key '${contextKey}' found.`, SCOPE)
            return
        }
        this.activeChildResource = resource
    }

    setActiveTableByReference (table: number | string) {
        const resource = typeof table === 'number'
                         ? this.tables[table]
                         : this._tables.find(t => t.name === table)
        if (!resource) {
            Log.error(`Cannot set active table; no table with designator '${table}' was found.`, SCOPE)
            return
        }
        this.activeTable = resource
    }
}
