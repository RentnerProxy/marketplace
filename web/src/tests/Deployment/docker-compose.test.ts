import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { PROJECT_CONFIG } from '@/config/app.config.ts'
import { validateProjectIdentity } from '@/scripts/Project/identity-validation.ts'
import { readComposeFixture } from './compose-fixture.ts'

const project = validateProjectIdentity(PROJECT_CONFIG)
const compose = await readComposeFixture()
const example = await readFile(
    new URL('../../../../.env.example', import.meta.url),
    'utf8',
)
const dockerfile = await readFile(
    new URL('../../../../Dockerfile', import.meta.url),
    'utf8',
)

describe('self-contained appliance deployment', function () {
    test('requires only one image, one env file and the two requested mounts', function () {
        expect(compose).toEqual({
            services: {
                [project.id]: {
                    image: project.imageRepository + ':v1.0.0-alpha.1',
                    restart: 'unless-stopped',
                    stop_grace_period: '4h10m',
                    ports: ['${APP_PORT:-6600}:3000'],
                    env_file: ['.env'],
                    volumes: [
                        project.id + '_data:/data',
                        '${BACKUP_PATH:-./backups}:/data/backups',
                    ],
                },
            },
            volumes: { [project.id + '_data']: null },
        })
    })

    test('keeps exactly the requested public configuration', function () {
        const keys = Array.from(
            example.matchAll(/^([A-Z_]+)=/gmu),
            ([, key]) => key,
        )
        expect(keys.toSorted()).toEqual([
            'APP_PORT',
            'AUTH_ENCRYPTION_KEY',
            'BACKUP_PATH',
            'MAIL_FROM',
            'MARKETPLACE_CANDIDATE_GITHUB_APP_CLIENT_ID',
            'MARKETPLACE_CANDIDATE_GITHUB_APP_INSTALLATION_ID',
            'MARKETPLACE_CANDIDATE_GITHUB_APP_PRIVATE_KEY_FILE',
            'MARKETPLACE_CANDIDATE_GITHUB_TOKEN',
            'OAUTH_DISCORD_CLIENT_ID',
            'OAUTH_DISCORD_CLIENT_SECRET',
            'OAUTH_GITHUB_CLIENT_ID',
            'OAUTH_GITHUB_CLIENT_SECRET',
            'OAUTH_GOOGLE_CLIENT_ID',
            'OAUTH_GOOGLE_CLIENT_SECRET',
            'ORIGIN',
            'POSTGRES_PASSWORD',
            'POSTGRES_USER',
            'SMTP_HOST',
            'SMTP_PASSWORD',
            'SMTP_PORT',
            'SMTP_SECURE',
            'SMTP_USER',
        ])
        expect(example).toContain('BACKUP_PATH=./backups')
        expect(example).not.toContain('APP_ORIGIN')
    })

    test('packages the server, tools and fixed private targets without a host control socket', function () {
        expect(dockerfile).toMatch(
            /^FROM postgres:18\.\d+-alpine3\.\d+@sha256:[a-f0-9]{64} AS postgres-runtime$/mu,
        )
        expect(dockerfile).toContain('COPY --from=postgres-runtime / /')
        for (const assignment of [
            'PGDATA=/data/postgresql/18/docker',
            'POSTGRES_HOST=127.0.0.1',
            'POSTGRES_PORT=5432',
            'POSTGRES_DB=' + project.databaseName,
            'BACKUP_DIR=/data/backups',
            'APP_STORAGE_DIR=/data/storage/public',
            'APP_PRIVATE_STORAGE_DIR=/data/storage/private',
            'VALKEY_URL=redis://127.0.0.1:6379',
        ])
            expect(dockerfile).toContain(assignment)
        expect(JSON.stringify(compose)).not.toContain('docker.sock')
        expect(dockerfile).toContain('--start-period=5m')
        expect(dockerfile).toContain(
            'ENTRYPOINT ["tini", "--", "container-entrypoint.sh"]',
        )
    })
})
