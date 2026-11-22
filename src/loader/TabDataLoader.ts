/**
 * Epicurrents tab data loader.
 * @package    epicurrents/tab-module
 * @copyright  2025 Sampsa Lohi
 * @license    Apache-2.0
 */

import { GenericStudyLoader } from '@epicurrents/core'
import type {
    ConfigStudyLoader,
    FileFormatExporter,
    FileFormatImporter,
    FileSystemItem,
    StudyContext,
    StudyListing,
} from '@epicurrents/core/types'
import type { TabularDataResource } from '#types'
import TabularData from '#root/src/TabularData'
import { Log } from 'scoped-event-log'

const SCOPE = 'TabDataLoader'

export default class TabDataLoader extends GenericStudyLoader {
    constructor (name: string, importer: FileFormatImporter, exporter?: FileFormatExporter) {
        super(name, ['tab'], importer, exporter)
    }

    get resourceModality () {
        return 'tab'
    }

    /**
     * Claim a loaded `study` for the tab modality. The format importers stamp no modality of their own, and a study
     * read for a listed resource is refused unless it carries the one the resource was listed under, so every loading
     * path claims it.
     */
    protected _claimAsTab (study: StudyContext | null): StudyContext | null {
        if (!study) {
            return null
        }
        study.modality = 'tab'
        return study
    }

    /**
     * The importer's worker for this loader. The worker is the consumer's: this package ships none, so the importer
     * is asked for the one registered under this loader's own modality, and a resource asks for it when it loads.
     */
    protected _getFileWorker () {
        return this._studyImporter?.getFileTypeWorker(`tab-${this.supportedModalities[0]}`) ?? null
    }

    createListedResource (listing: StudyListing) {
        // Kept out of `_resources`, which is where a read study's resource is found by index.
        return new TabularData(listing.name, undefined, () => this._getFileWorker())
    }

    async getResource (idx: number | string = -1): Promise<TabularDataResource | null> {
        const loaded = await super.getResource(idx)
        if (loaded) {
            return loaded as TabularDataResource
        } else if (!this._study) {
            return null
        }
        // Create a new resource from the loaded study.
        if (!this._study.name) {
            Log.error(
                `Cannot construct a tab data resource from given study context; it is missing required properties.`,
                SCOPE
            )
            return null
        }
        // Built unloaded, as a listed resource is: the loader that opened the study loads it straight after.
        const tab = new TabularData(
            this._study.name,
            this._study,
            () => this._getFileWorker(),
        )
        tab.state = 'loaded'
        this._resources.push(tab)
        // Clear the loaded study.
        this._study = null
        return tab
    }

    async loadFromDirectory (dir: FileSystemItem, config?: ConfigStudyLoader): Promise<StudyContext | null> {
        return this._claimAsTab(await super.loadFromDirectory(dir, config))
    }

    async loadFromFile (file: File, config?: ConfigStudyLoader, preStudy?: StudyContext) {
        return this._claimAsTab(await super.loadFromFile(file, config, preStudy))
    }

    async loadFromUrl (fileUrl: string, config?: ConfigStudyLoader, preStudy?: StudyContext) {
        return this._claimAsTab(await super.loadFromUrl(fileUrl, config, preStudy))
    }
}
