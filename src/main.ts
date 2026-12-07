// Composition root: builds the configuration, clients and services, then starts the server.

import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Deps } from './app/deps.ts';
import { loadConfig } from './config.ts';
import { ArcadeClient, DbError } from './platform/arcade/client.ts';
import { ensureDatabase, ensureSchema } from './platform/arcade/schema.ts';
import { registerAuth } from './platform/http/auth.ts';
import { createServer, registerErrorLogging, staticRoute } from './platform/http/server.ts';
import { createLogger } from './platform/logger.ts';
import { Mailer } from './platform/mail/mailer.ts';
import { NomadClient } from './platform/nomad/nomad.ts';
import { SolrClient } from './platform/solr/solr.ts';
import { SseHub } from './platform/sse/hub.ts';
import { DataLayout } from './platform/storage/layout.ts';
import { GraphStore } from './shared/graph-store.ts';
import { AccessService } from './modules/access/access.ts';
import { BatchState } from './modules/batches/batch-state.ts';
import { FilesService } from './modules/files/files.ts';
import { DemosService } from './modules/demos/demos.ts';
import { DemoExporter } from './modules/demos/exporter.ts';
import { DemoImporter } from './modules/demos/importer.ts';
import { demoRoutes } from './modules/demos/routes.ts';
import { ProjectCovers } from './modules/projects/covers.ts';
import { fileRoutes } from './modules/files/routes.ts';
import { FiltersService } from './modules/filters/filters.ts';
import { GraphService } from './modules/graph/graph.ts';
import { graphRoutes } from './modules/graph/routes.ts';
import { BackgroundDeletes } from './modules/graph/deletes.ts';
import { miscRoutes } from './modules/misc/routes.ts';
import { NodesService } from './modules/nodes/nodes.ts';
import { ProcessingService } from './modules/processing/processing.ts';
import { PipelineRuns } from './modules/pipelines/runs.ts';
import { PipelineDefinitions } from './modules/pipelines/definitions.ts';
import { pipelineRoutes } from './modules/pipelines/routes.ts';
import { processingRoutes } from './modules/processing/routes.ts';
import { DeskGraph } from './modules/projects/desk-graph.ts';
import { ProjectsService } from './modules/projects/projects.ts';
import { projectRoutes } from './modules/projects/routes.ts';
import { PromptsService } from './modules/prompts/prompts.ts';
import { Publisher } from './modules/queue/publisher.ts';
import { JobQueue } from './modules/queue/queue.ts';
import { ResultsService } from './modules/results/results.ts';
import { resultRoutes } from './modules/results/routes.ts';
import { SemanticSearch } from './modules/semantic/semantic.ts';
import { semanticRoutes } from './modules/semantic/routes.ts';
import { RoisService } from './modules/rois/rois.ts';
import { ServiceGroupsService } from './modules/service-groups/service-groups.ts';
import { TokenBudget } from './modules/usage/token-budget.ts';
import { SecretVault } from './modules/secrets/vault.ts';
import { ServiceHelp } from './modules/service-help/bundle.ts';
import { loadFilters } from './modules/services/matching.ts';
import { ServiceRegistry } from './modules/services/registry.ts';
import { serviceRoutes } from './modules/services/routes.ts';
import { ZipJobs } from './modules/sets/zip-jobs.ts';
import { NerService } from './modules/tags/ner.ts';
import { SetMerge } from './modules/sets/merge.ts';
import { setRoutes } from './modules/sets/routes.ts';
import { tagRoutes } from './modules/tags/routes.ts';
import { TagsService } from './modules/tags/tags.ts';
import { ThumbnailService } from './modules/thumbnails/thumbnails.ts';
import { userRoutes } from './modules/users/routes.ts';
import { UsersService } from './modules/users/users.ts';

async function main(): Promise<void> {
    const config = loadConfig();
    const logger = createLogger(config.dataDir, config.logLevel);
    logger.info(`Data directory: ${config.dataDir}`);
    for (const dir of ['files', 'processes', 'sets', 'projects', 'uploads', 'layouts', 'tmp']) {
        await fsp.mkdir(path.join(config.dataDir, dir), { recursive: true });
    }

    const nomad = new NomadClient(config.nomad.url, config.nomad.podman);
    if (config.nomad.enabled) {
        try {
            await nomad.status();
        } catch (error) {
            logger.error(`Nomad connection failed: ${(error as Error).message}`);
            process.exit(1);
        }
    }

    if (!config.db.password) {
        logger.error('DB_PASSWORD not set! Exiting...');
        process.exit(1);
    }
    const db = new ArcadeClient({ ...config.db, log: (m) => logger.debug(m) });
    logger.info(`ArcadeDB: ${config.db.url} (${config.db.legacy ? 'legacy 23.x mode' : 'current mode'})`);
    let created = false;
    const describe = (error: unknown): string => {
        const e = error as DbError;
        let text = e.message + (e instanceof DbError && e.detail ? ` (${e.detail})` : '');
        if (e instanceof DbError && e.status === 403 && !/password/i.test(e.detail || '')) {
            text += `. DB_USER (${config.db.user}) may not create databases: create ${config.dbName} as root, or use DB_USER=root.`;
        }
        return text;
    };
    for (let attempt = 1; ; attempt += 1) {
        try {
            created = await ensureDatabase(db, (m) => logger.warn(m));
            break;
        } catch (error) {
            if (attempt >= 2) {
                logger.error(`Could not init database at ${config.db.url}: ${describe(error)}`);
                process.exit(1);
            }
            logger.warn(`Could not init database, trying again in 10 seconds... ${describe(error)}`);
            await new Promise((r) => setTimeout(r, 10000));
        }
    }
    await ensureSchema(db, (m) => logger.warn(m));

    const layout = new DataLayout(config.dataDir);
    const store = new GraphStore(db);
    const sse = new SseHub();
    const solr = new SolrClient({ ...config.solr, log: (m) => logger.warn(m) });
    const queue = new JobQueue(config.queue);
    queue.open();
    queue.startSweeper((m) => logger.info(m));
    const publisher = new Publisher(queue, (rid) => store.projectRidOf(rid), logger, config.queue.logContext);
    const access = new AccessService(db);
    const tags = new TagsService(db, access);
    const users = new UsersService(db, store, (rid) => tags.createEntityTypes(rid));
    if (created) logger.info('Database created');
    await users.ensureDefaultAdmin();

    const registry = new ServiceRegistry(config.serviceRegistryPath, config.consumerTtlSeconds);
    await registry.load();
    const nodes = new NodesService(db, store, layout, { log: (m) => logger.warn(m) });
    const deskGraph = new DeskGraph(db, config.apiUrl);
    const thumbnails = new ThumbnailService(publisher, layout);
    const files = new FilesService({ db, store, layout, access, nodes, tags, thumbnails, registry, deskGraph, sse, apiUrl: config.apiUrl, maxVersionTextBytes: config.maxVersionTextBytes });
    const batches = new BatchState(db, store);
    const tokenBudget = new TokenBudget(db);
    const secrets = new SecretVault({ idleMs: config.secretIdleMinutes * 60_000 });
    secrets.start();
    const processing = new ProcessingService({ db, store, layout, access, nodes, files, registry, publisher, batches, sse, solr, tokenBudget, secrets, apiUrl: config.apiUrl, log: (m) => logger.error(m) });
    const pipelineRuns = config.pipelinesEnabled ? new PipelineRuns(queue, (run) => processing.preparePipelineStep(run)) : null;
    tags.setTagSync((fileRid, userRid, fields) => processing.syncTags(fileRid, userRid, fields));
    // Links made before TagLink.project_rid existed get their desk in the background.
    tags.backfillLinkProjects((m) => logger.info(m)).catch((error) => logger.error(`TagLink desk backfill failed: ${(error as Error).message}`));
    const ner = new NerService(db, solr);
    const graph = new GraphService(db, store, access, tags, solr, layout);
    const deletes = new BackgroundDeletes(graph, store, access, queue, sse, (m) => logger.warn(m));
    deletes.resumePending();
    const filters = new FiltersService(db, store, layout, access, nodes, solr);
    filters.setFilters(await loadFilters(config.filtersDir, (m) => logger.warn(m)));

    const projects = new ProjectsService(db, store, layout, access, { expirationDays: config.projectExpirationDays, quotaGb: config.diskQuotaGb });
    const covers = new ProjectCovers(db, store, layout, access, config.apiUrl);
    const demoImporter = new DemoImporter(db, store, layout, projects, {
        syncSetManifest: (rid) => nodes.syncSetManifest(rid),
        reindex: (projectRid, userRid) => processing.reindexProject(projectRid, userRid, (fileRid) => tags.reindexFileTags(fileRid, userRid), () => ner.reindexProject(userRid, projectRid)),
        log: (m) => logger.warn(m),
    });
    const demos = new DemosService({ dataDir: config.dataDir, access, covers, exporter: new DemoExporter(db, layout, config.apiUrl), importer: demoImporter });

    const deps: Deps = {
        config, logger, mailer: new Mailer(config.mail, logger), db, store, layout, sse, solr, nomad, queue, publisher, access, users, projects, covers, demos,
        deskGraph, nodes, graph, deletes, files, thumbnails,
        semantic: new SemanticSearch({ db, access, registry, publisher, sse, layout, logger }),
        setMerge: new SetMerge(db, store, layout, access, nodes),
        zipJobs: new ZipJobs(layout, files, publisher, config.setZipJobTtlMs, registry),
        registry,
        serviceHelp: new ServiceHelp({ dir: path.join(config.helpDir, 'services'), bundleMaxFiles: config.help.bundleMaxFiles, archiveMaxBytes: config.help.archiveMaxBytes, archiveMaxEntries: config.help.archiveMaxEntries }),
        processing, batches,
        results: new ResultsService({ db, store, layout, nodes, batches, tags, ner, thumbnails, registry, sse, logger, apiUrl: config.apiUrl }),
        tags,
        ner,
        filters,
        rois: new RoisService(db, store, access, graph, tags, files),
        prompts: new PromptsService(db),
        serviceGroups: new ServiceGroupsService(db, store, registry, config.dataDir),
        tokenBudget,
        secrets,
    };

    const server = await createServer(config.port, config.publicDir);
    await registerAuth(server, {
        development: config.development,
        devUser: config.devUser,
        serviceToken: config.serviceToken,
        legacyMail: config.serviceAuthLegacyMail,
        lookup: (mail) => users.find(mail),
        logger,
    });
    registerErrorLogging(server, logger);
    server.route([
        staticRoute(),
        ...miscRoutes(deps),
        ...userRoutes(deps),
        ...projectRoutes(deps),
        ...demoRoutes(deps),
        ...fileRoutes(deps),
        ...setRoutes(deps),
        ...graphRoutes(deps),
        ...processingRoutes(deps),
        ...(pipelineRuns ? pipelineRoutes({ runs: pipelineRuns, definitions: new PipelineDefinitions(queue), access, db, processing }) : []),
        ...resultRoutes(deps),
        ...semanticRoutes(deps),
        ...serviceRoutes(deps),
        ...tagRoutes(deps),
    ]);
    await server.start();
    logger.info(`MessyDesk running at: ${server.info.uri}`);

    let pipelineCycle: Promise<void> | null = null;
    const reconcilePipelines = () => {
        if (!pipelineRuns || pipelineCycle) return;
        pipelineCycle = (async () => {
            for (const id of pipelineRuns.activeIds()) {
                try {
                    const before = pipelineRuns.get(id);
                    const after = await pipelineRuns.reconcile(id);
                    if (before && after && (before.attemptId !== after.attemptId || before.status !== after.status)) {
                        sse.send(after.userRid, { command: 'pipeline_run_updated', project: after.projectRid, run: after.id });
                    }
                } catch (error) {
                    logger.error(`Pipeline reconciliation failed for ${id}: ${(error as Error).message}`);
                }
            }
        })().catch((error) => logger.error(`Could not list active pipeline runs: ${(error as Error).message}`))
            .then(() => { pipelineCycle = null; });
    };
    const pipelineTimer = pipelineRuns ? setInterval(reconcilePipelines, 1000) : null;
    reconcilePipelines();

    const shutdown = async () => {
        logger.info('Shutting down');
        if (pipelineTimer) clearInterval(pipelineTimer);
        sse.closeAll();
        await server.stop({ timeout: 5000 });
        await pipelineCycle;
        await processing.idle();
        await deletes.idle();
        await nodes.flushAllManifests();
        secrets.stop();
        queue.close();
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
