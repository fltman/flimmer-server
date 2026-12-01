/**
 * Soft-deleted shots (`shots.deleted_at`) never show anywhere: every query that reads shots
 * uses one of these. A deleted shot can be restored (`POST /api/shots/:id/restore`) and is
 * never purged automatically. `test/shots-scope.test.ts` fails on a query without the scope.
 *
 *   db.select().from(shots).where(and(eq(shots.sceneId, id), activeShot))
 *   db.query.shots.findMany({ where: and(inArray(shots.sceneId, ids), activeShot) })
 *   db.query.scenes.findFirst({ with: { shots: { where: activeShotsWith } } })
 *   sql`... from shots sh where ... and ${activeShotSql('sh')}`
 *
 * Assets in the trash (`assets.deleted_at`) are the same: lists, search, lookup, versions and
 * the workspace browser use `activeAsset`, and `test/assets-scope.test.ts` fails on a query
 * without it. The few that read trashed assets on purpose (restore, purge, access checks)
 * carry a marker `// assets-scope: <reason>`. A trashed asset is restorable
 * (`POST /api/assets/:id/restore`) until `npm run purge:assets` removes it; never automatically.
 *
 *   db.query.assets.findFirst({ where: and(eq(assets.id, id), activeAsset) })
 *   sql`... from assets a where ... and ${activeAssetSql('a')}`
 *
 * Stories and scenes in the trash (`stories.deleted_at`, `scenes.deleted_at`) are the same:
 * `activeStory` and `activeScene`, and `test/structure-scope.test.ts` fails on a query without
 * them (markers `// stories-scope: <reason>` and `// scenes-scope: <reason>`). Putting a story
 * in the trash marks its scenes and their shots too, and a scene its shots
 * (services/structure-trash.ts), so each table's own filter is enough: a query on shots needs
 * no join to see that the scene is in the trash.
 * Stories, scenes and shots stay in the trash until `npm run purge:structure` removes them
 * (services/structure-purge.ts); never automatically.
 *
 *   db.query.projects.findFirst({ with: { stories: { where: activeStoriesWith, with: { scenes: { where: activeScenesWith } } } } })
 */
import { isNull, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { assets, scenes, shots, stories } from './schema.js';

/** `shots.deleted_at IS NULL`, for `where` clauses on the shots table. */
export const activeShot: SQL = isNull(shots.deletedAt);

/** The same filter for a relational `with: { shots: { where } }` (the shots of a scene). */
export const activeShotsWith = (s: { deletedAt: typeof shots.deletedAt }) => isNull(s.deletedAt);

/** The same filter in raw SQL, for an aliased shots table (`sh.deleted_at is null`). */
export const activeShotSql = (alias = 'shots'): SQL => sql.raw(`${alias}.deleted_at is null`);

/** `assets.deleted_at IS NULL`: the asset is not in the trash. */
export const activeAsset: SQL = isNull(assets.deletedAt);

/** The same filter for a relational `with: { asset: { where } }`. */
export const activeAssetsWith = (a: { deletedAt: typeof assets.deletedAt }) => isNull(a.deletedAt);

/** The same filter in raw SQL, for an aliased assets table (`a.deleted_at is null`). */
export const activeAssetSql = (alias = 'assets'): SQL => sql.raw(`${alias}.deleted_at is null`);

/** `stories.deleted_at IS NULL`: the story is not in the trash. */
export const activeStory: SQL = isNull(stories.deletedAt);

/** The same filter for a relational `with: { stories: { where } }`. */
export const activeStoriesWith = (s: { deletedAt: typeof stories.deletedAt }) => isNull(s.deletedAt);

/** The same filter in raw SQL, for an aliased stories table (`st.deleted_at is null`). */
export const activeStorySql = (alias = 'stories'): SQL => sql.raw(`${alias}.deleted_at is null`);

/** `scenes.deleted_at IS NULL`: the scene is not in the trash (nor is its story). */
export const activeScene: SQL = isNull(scenes.deletedAt);

/** The same filter for a relational `with: { scenes: { where } }`. */
export const activeScenesWith = (s: { deletedAt: typeof scenes.deletedAt }) => isNull(s.deletedAt);

/** The same filter in raw SQL, for an aliased scenes table (`sc.deleted_at is null`). */
export const activeSceneSql = (alias = 'scenes'): SQL => sql.raw(`${alias}.deleted_at is null`);

/**
 * For rows that only point at a scene (a shoot day's scenes, a scene's characters): the scene
 * they point at is not in the trash. `scene` is the row's scene id column.
 *
 *   db.query.shootDayScenes.findMany({ where: (t) => inActiveScene(t.sceneId) })
 */
export const inActiveScene = (scene: AnyColumn | SQL): SQL =>
  sql`not exists (select 1 from scenes trashed_scene where trashed_scene.id = ${scene} and trashed_scene.deleted_at is not null)`;
