// @vitest-environment jsdom
/**
 * Tests for listing a tabular data study and loading it in place, through the real application and the real loader.
 *
 * The loader and core's listing path are driven together because the contract lives between them: which loader
 * method a listing's source is read through, the modality the read has to come back under, and which object the
 * setup runs on. The importer and the worker are doubles; the importer is shaped like the real ones, declaring no
 * modalities and filling the study it is handed.
 * @package    epicurrents/tab-module
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Epicurrents } from '@epicurrents/core'
import type { DataResource, MediaDataset, StudyContext } from '@epicurrents/core/types'
import { columns, workerDouble } from './double'

import TabDataLoader from '#loader/TabDataLoader'
import TabDataService from '#service/TabDataService'
import TabularData from '#root/src/TabularData'

/** An importer that declares no modalities and fills the study it reads, from a URL or from a file. */
const importerDouble = (worker: Worker) => {
    const importer = {
        name: 'TabImporter',
        study: null as StudyContext | null,
        studyLoader: null as unknown,
        getFileTypeWorker: vi.fn((_override?: string) => worker),
        importFile: vi.fn(async (file: File) => {
            importer.study!.files = [{ file, role: 'data' } as StudyContext['files'][number]]
            return true
        }),
        importUrl: vi.fn(async (url: string) => {
            importer.study!.files = [{ role: 'data', url } as StudyContext['files'][number]]
            return true
        }),
        isSupportedModality: () => false,
        matchName: () => true,
        registerMemoryManager: vi.fn(),
        registerStudy: (study: StudyContext) => {
            importer.study = study
        },
    }
    return importer
}

const firstTable = { configuration: columns, label: 'First', name: 'first', sections: [] }

describe('a listed tabular data study', () => {
    let app: Epicurrents
    let dataset: MediaDataset
    let importer: ReturnType<typeof importerDouble>
    let worker: ReturnType<typeof workerDouble>

    /** Answer the setup commission once the load has posted it. */
    const answerSetup = async (data: { [key: string]: unknown } = { studies: {}, tables: [firstTable] }) => {
        await vi.waitFor(() => expect(worker.worker.postedFor('setup-worker')).toHaveLength(1))
        worker.worker.replyTo('setup-worker', data)
    }

    beforeEach(() => {
        ;(window as unknown as { __EPICURRENTS__: undefined }).__EPICURRENTS__ = undefined
        app = new Epicurrents()
        app.runtime.APP.datasets.length = 0
        app.runtime.APP.activeDataset = null
        app.registerModule('tab', { runtime: {}, settings: {} } as never)
        worker = workerDouble()
        importer = importerDouble(worker.asWorker)
        app.registerStudyImporter('tab/url', 'Tab', 'url', new TabDataLoader('TabLoader', importer as never))
        dataset = app.createDataset('dataset', true)
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('is listed as a tabular data resource that has read nothing and asked for no worker', () => {
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })
        expect(listed).toBeInstanceOf(TabularData)
        expect(listed?.isListed).toBe(true)
        expect(importer.importUrl).not.toHaveBeenCalled()
        expect(importer.getFileTypeWorker).not.toHaveBeenCalled()
    })

    it('loads in place on activation, from the study it reads from a URL', async () => {
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        app.runtime.setActiveResource(listed)
        await answerSetup()
        await vi.waitFor(() => expect(listed.state).toBe('ready'))
        expect(dataset.resources.map(ctx => ctx.resource)).toEqual([listed])
        expect(listed.source?.modality).toBe('tab')
        expect(listed.source?.files[0].url).toBe('blob:tab')
        expect((listed as TabularData).tables.map(t => t.name)).toEqual(['first'])
        expect(importer.getFileTypeWorker).toHaveBeenCalledTimes(1)
        expect(importer.getFileTypeWorker).toHaveBeenCalledWith('tab-tab')
    })

    it('loads in place from the study it reads from a file', async () => {
        const file = new File(['a,b'], 'table.csv')
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: file }, { dataset })!
        const loading = listed.load()
        await answerSetup()
        expect(await loading).toBe(true)
        expect(listed.state).toBe('ready')
        expect(importer.importFile).toHaveBeenCalledTimes(1)
        // Claimed by the loader on the file path too; a study read under another modality is refused.
        expect(listed.source?.modality).toBe('tab')
        expect(listed.source?.files[0].file).toBe(file)
    })

    it('sends the labels a load hook gave it once the worker is set up', async () => {
        const labels = [{ name: 'label' }] as DataResource['labels']
        const listed = app.listStudy({
            loader: 'tab/url',
            name: 'Listed',
            onLoad: (resource) => {
                resource.labels = labels
            },
            source: 'blob:tab',
        }, { dataset })!
        const loading = listed.load()
        await answerSetup()
        expect(await loading).toBe(true)
        const saved = worker.worker.postedFor('save-annotations')
        expect(saved).toHaveLength(1)
        expect(saved[0].labels).toMatchObject([{ name: 'label' }])
    })

    it('is left in error, on the same resource, when the read fails', async () => {
        importer.importUrl.mockResolvedValue(false)
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        expect(await listed.load()).toBe(false)
        expect(listed.state).toBe('error')
        expect(listed.errorReason).toBe('Reading the study failed')
        expect(dataset.resources.map(ctx => ctx.resource)).toEqual([listed])
        expect(importer.getFileTypeWorker).not.toHaveBeenCalled()
        expect(worker.worker.posted).toHaveLength(0)
    })

    it('is left in error with the reason of the worker when the setup is refused', async () => {
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        const loading = listed.load()
        await answerSetup({ error: 'No source.', success: false })
        expect(await loading).toBe(false)
        expect(listed.state).toBe('error')
        expect(listed.errorReason).toBe('No source.')
    })

    it('is left listed, with the service of the load shut down, when it is unloaded while it loads', async () => {
        const destroy = vi.spyOn(TabDataService.prototype, 'destroy').mockResolvedValue(undefined)
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        const loading = listed.load()
        await vi.waitFor(() => expect(worker.worker.postedFor('setup-worker')).toHaveLength(1))
        await listed.unload()
        expect(listed.state).toBe('added')
        await answerSetup()
        expect(await loading).toBe(false)
        expect(listed.state).toBe('added')
        expect(listed.errorReason).toBe('')
        expect((listed as TabularData).tables).toHaveLength(0)
        expect(destroy).toHaveBeenCalledTimes(1)
        expect((listed as unknown as { _service: unknown })._service).toBe(null)
    })

    it('starts a load of its own after an unload rather than joining the one it superseded', async () => {
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        const first = listed.load()
        await vi.waitFor(() => expect(worker.worker.postedFor('setup-worker')).toHaveLength(1))
        await listed.unload()
        const second = listed.load()
        await vi.waitFor(() => expect(worker.worker.postedFor('setup-worker')).toHaveLength(2))
        worker.worker.replyTo('setup-worker', { studies: {}, tables: [firstTable] })
        expect(await second).toBe(true)
        expect(listed.state).toBe('ready')
        expect((listed as TabularData).tables.map(t => t.name)).toEqual(['first'])
        void first
    })

    /** The phases of `initial-setup` the resource dispatches, in order. */
    const setupPhases = (listed: DataResource) => {
        const phases = [] as string[]
        listed.addEventListener('initial-setup', () => phases.push('before'), 'test', 'before')
        listed.addEventListener('initial-setup', () => phases.push('after'), 'test', 'after')
        return phases
    }

    it('closes the setup a superseded load opened, so its phases stay paired', async () => {
        vi.spyOn(TabDataService.prototype, 'destroy').mockResolvedValue(undefined)
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        const phases = setupPhases(listed)
        const loading = listed.load()
        await vi.waitFor(() => expect(worker.worker.postedFor('setup-worker')).toHaveLength(1))
        expect(phases).toEqual(['before'])
        await listed.unload()
        await answerSetup()
        expect(await loading).toBe(false)
        expect(phases).toEqual(['before', 'after'])
        expect((listed as TabularData).tables).toHaveLength(0)
    })

    it('pairs the setup phases of a load that succeeds', async () => {
        const loaded = app.listStudy({ loader: 'tab/url', name: 'Loaded', source: 'blob:tab' }, { dataset })!
        const loadedPhases = setupPhases(loaded)
        const loading = loaded.load()
        await answerSetup()
        expect(await loading).toBe(true)
        expect(loadedPhases).toEqual(['before', 'after'])
    })

    it('dispatches nothing on a resource destroyed while it loads', async () => {
        vi.spyOn(TabDataService.prototype, 'destroy').mockResolvedValue(undefined)
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        const loading = listed.load()
        await vi.waitFor(() => expect(worker.worker.postedFor('setup-worker')).toHaveLength(1))
        void listed.destroy()
        expect(listed.state).toBe('destroyed')
        const dispatched = vi.spyOn(listed, 'dispatchEvent')
        worker.worker.replyTo('setup-worker', { studies: {}, tables: [firstTable] })
        expect(await loading).toBe(false)
        expect(dispatched).not.toHaveBeenCalled()
    })

    it('shuts down its service and lets go of the worker source when it is destroyed', async () => {
        const destroy = vi.spyOn(TabDataService.prototype, 'destroy').mockResolvedValue(undefined)
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        const loading = listed.load()
        await answerSetup()
        expect(await loading).toBe(true)
        const internals = listed as unknown as { _getWorker: unknown, _service: unknown }
        expect(internals._service).toBeInstanceOf(TabDataService)
        void listed.destroy()
        expect(destroy).toHaveBeenCalledTimes(1)
        expect(internals._service).toBe(null)
        expect(internals._getWorker).toBe(null)
        expect(listed.state).toBe('destroyed')
    })

    it('is destroyed even when its worker refuses to shut down', async () => {
        vi.spyOn(TabDataService.prototype, 'destroy').mockRejectedValue(new Error('no answer'))
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        const loading = listed.load()
        await answerSetup()
        expect(await loading).toBe(true)
        void listed.destroy()
        expect(listed.state).toBe('destroyed')
        // The refusal is handled where the shutdown was started.
        await new Promise(resolve => setTimeout(resolve, 0))
    })

    it('is deactivated when its setup is refused, and loads on a new service when it is selected again', async () => {
        const destroy = vi.spyOn(TabDataService.prototype, 'destroy').mockResolvedValue(undefined)
        const listed = app.listStudy({ loader: 'tab/url', name: 'Listed', source: 'blob:tab' }, { dataset })!
        const internals = listed as unknown as { _service: unknown }
        const phases = setupPhases(listed)
        app.runtime.setActiveResource(listed)
        await answerSetup({ error: 'No source.', success: false })
        await vi.waitFor(() => expect(listed.state).toBe('error'))
        expect(listed.errorReason).toBe('No source.')
        expect(listed.isActive).toBe(false)
        // Nothing of the failed attempt is left alive.
        expect(destroy).toHaveBeenCalledTimes(1)
        expect(internals._service).toBe(null)
        expect(listed.canRetryLoad).toBe(true)
        app.selectActiveResource(listed)
        expect(listed.state).toBe('loading')
        await vi.waitFor(() => expect(worker.worker.postedFor('setup-worker')).toHaveLength(2))
        worker.worker.replyTo('setup-worker', { studies: {}, tables: [firstTable] })
        await vi.waitFor(() => expect(listed.state).toBe('ready'))
        expect(listed.isActive).toBe(true)
        expect(listed.errorReason).toBe('')
        expect((listed as TabularData).tables.map(t => t.name)).toEqual(['first'])
        expect(phases).toEqual(['before', 'after', 'before', 'after'])
        // The study was read once; the retry set up from the one the resource kept.
        expect(importer.importUrl).toHaveBeenCalledTimes(1)
        expect(importer.getFileTypeWorker).toHaveBeenCalledTimes(2)
        expect(internals._service).toBeInstanceOf(TabDataService)
        expect(destroy).toHaveBeenCalledTimes(1)
    })
})
