
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { pool } = require("../config/database");
const storage = require("./storageService");

const ENCRYPTED_STORAGE_DIR = path.resolve(
    __dirname,
    "..",
    "storage",
    "encrypted"
);

const BACKUP_ROOT_DIR = path.resolve(
    __dirname,
    "..",
    "storage",
    "backups"
);

const MANIFEST_FILE = "manifest.json";
const REMOTE_BACKUP_PREFIX = "tigris://backups/";

const BACKUP_NAME_PATTERN = /^backup-[a-f0-9]{32}$/i;
const VAULT_NAME_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.vault$/i;

function isTigrisEnabled() {
    return process.env.STORAGE_BACKEND === "tigris";
}

function isRemoteBackup(backup) {
    return (
        typeof backup?.backup_path === "string" &&
        backup.backup_path.startsWith(REMOTE_BACKUP_PREFIX)
    );
}

function getRemoteBackupPrefix(backup) {
    if (
        !backup ||
        typeof backup.backup_name !== "string" ||
        !BACKUP_NAME_PATTERN.test(backup.backup_name) ||
        backup.backup_path !==
            `${REMOTE_BACKUP_PREFIX}${backup.backup_name}`
    ) {
        const error = new Error("Invalid remote backup path.");
        error.code = "BACKUP_INVALID_PATH";
        throw error;
    }

    return `backups/${backup.backup_name}`;
}

function getRemoteVaultKey(file) {
    if (
        !file ||
        typeof file.stored_name !== "string" ||
        !VAULT_NAME_PATTERN.test(file.stored_name) ||
        file.storage_path !== `tigris://vault/${file.stored_name}`
    ) {
        const error = new Error("Invalid remote vault file path.");
        error.code = "VAULT_FILE_INVALID_PATH";
        throw error;
    }

    return `vault/${file.stored_name}`;
}

function isInsideDirectory(parent, candidate) {
    const relative = path.relative(parent, candidate);

    return (
        relative !== "" &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
    );
}

function validateVaultFileName(name) {
    return (
        typeof name === "string" &&
        VAULT_NAME_PATTERN.test(name) &&
        path.basename(name) === name
    );
}

async function ensureDirectories() {
    await fs.mkdir(ENCRYPTED_STORAGE_DIR, {
        recursive: true,
        mode: 0o700
    });

    await fs.mkdir(BACKUP_ROOT_DIR, {
        recursive: true,
        mode: 0o700
    });
}

function sha256(data) {
    return crypto
        .createHash("sha256")
        .update(data)
        .digest("hex");
}

function safeHashEquals(expected, actual) {
    if (
        typeof expected !== "string" ||
        typeof actual !== "string" ||
        !/^[a-f0-9]{64}$/i.test(expected) ||
        !/^[a-f0-9]{64}$/i.test(actual)
    ) {
        return false;
    }

    return crypto.timingSafeEqual(
        Buffer.from(expected, "hex"),
        Buffer.from(actual, "hex")
    );
}

function calculateManifestHash(manifest) {
    return sha256(
        Buffer.from(JSON.stringify(manifest), "utf8")
    );
}

function getBackupHmacKey() {
    const value = process.env.BACKUP_MANIFEST_HMAC_KEY;

    if (
        typeof value !== "string" ||
        !/^[a-f0-9]{64}$/i.test(value)
    ) {
        throw new Error(
            "BACKUP_MANIFEST_HMAC_KEY is missing or invalid."
        );
    }

    return Buffer.from(value, "hex");
}

function calculateManifestHmac(manifest) {
    const key = getBackupHmacKey();

    try {
        return crypto
            .createHmac("sha256", key)
            .update(JSON.stringify(manifest), "utf8")
            .digest("hex");
    } finally {
        key.fill(0);
    }
}

function verifyManifestHmac(manifest, expectedHmac) {
    if (
        typeof expectedHmac !== "string" ||
        !/^[a-f0-9]{64}$/i.test(expectedHmac)
    ) {
        return false;
    }

    const actualHmac = calculateManifestHmac(manifest);

    return crypto.timingSafeEqual(
        Buffer.from(expectedHmac, "hex"),
        Buffer.from(actualHmac, "hex")
    );
}

function isCanonicalBase64(value, expectedLength) {
    if (
        typeof value !== "string" ||
        value.length === 0
    ) {
        return false;
    }

    const decoded = Buffer.from(value, "base64");

    try {
        return (
            decoded.length === expectedLength &&
            decoded.toString("base64") === value
        );
    } finally {
        decoded.fill(0);
    }
}

function validateBackupMetadata(metadata) {
    if (
        !metadata ||
        typeof metadata.originalFileId !== "string" ||
        !/^[1-9]\d{0,19}$/.test(metadata.originalFileId) ||
        typeof metadata.originalName !== "string" ||
        metadata.originalName.trim().length === 0 ||
        metadata.originalName.length > 255 ||
        !Number.isSafeInteger(metadata.fileSize) ||
        metadata.fileSize < 0 ||
        !Number.isSafeInteger(metadata.keyVersion) ||
        metadata.keyVersion < 1 ||
        typeof metadata.encryptedDek !== "string" ||
        typeof metadata.fileIv !== "string" ||
        typeof metadata.fileAuthTag !== "string" ||
        metadata.encryptionVersion !== "v1" ||
        typeof metadata.fileHash !== "string" ||
        !/^[a-f0-9]{64}$/i.test(metadata.fileHash) ||
        !(
            metadata.mimeType === null ||
            typeof metadata.mimeType === "string"
        )
    ) {
        const error = new Error(
            "Invalid vault metadata in backup manifest."
        );
        error.code = "BACKUP_METADATA_INVALID";
        throw error;
    }

    let encryptedDEK;

    try {
        encryptedDEK = JSON.parse(metadata.encryptedDek);
    } catch {
        const error = new Error(
            "Invalid encrypted DEK metadata."
        );
        error.code = "BACKUP_METADATA_INVALID";
        throw error;
    }

    if (
        !encryptedDEK ||
        typeof encryptedDEK.encrypted !== "string" ||
        !isCanonicalBase64(encryptedDEK.encrypted, 32) ||
        !isCanonicalBase64(encryptedDEK.iv, 12) ||
        !isCanonicalBase64(encryptedDEK.authTag, 16)
    ) {
        const error = new Error(
            "Invalid encrypted DEK metadata."
        );
        error.code = "BACKUP_METADATA_INVALID";
        throw error;
    }
}

async function readLocalBackupFile(backupPath, fileName) {
    if (!validateVaultFileName(fileName)) {
        const error = new Error("Invalid backup file name.");
        error.code = "BACKUP_INVALID_PATH";
        throw error;
    }

    const filePath = path.resolve(backupPath, fileName);

    if (!isInsideDirectory(backupPath, filePath)) {
        const error = new Error("Invalid backup file path.");
        error.code = "BACKUP_INVALID_PATH";
        throw error;
    }

    const realFilePath = await fs.realpath(filePath);

    if (!isInsideDirectory(backupPath, realFilePath)) {
        const error = new Error(
            "Backup file is outside its directory."
        );
        error.code = "BACKUP_INVALID_PATH";
        throw error;
    }

    const stat = await fs.stat(realFilePath);

    if (!stat.isFile()) {
        const error = new Error(
            "Backup entry is not a regular file."
        );
        error.code = "BACKUP_INVALID_PATH";
        throw error;
    }

    return fs.readFile(realFilePath);
}

/*
|--------------------------------------------------------------------------
| READ AND VERIFY BACKUP
|--------------------------------------------------------------------------
| Supports:
| - Legacy local backups
| - Local manifest version 1
| - Local manifest version 2
| - Tigris manifest version 2
|--------------------------------------------------------------------------
*/

async function readAndVerifyBackup(backup) {
    if (
        !backup ||
        typeof backup.backup_name !== "string" ||
        !BACKUP_NAME_PATTERN.test(backup.backup_name)
    ) {
        const error = new Error("Invalid backup record.");
        error.code = "BACKUP_INVALID_PATH";
        throw error;
    }

    const remote = isRemoteBackup(backup);

    let backupPath = null;
    let remotePrefix = null;

    if (remote) {
        remotePrefix = getRemoteBackupPrefix(backup);
    } else {
        if (typeof backup.backup_path !== "string") {
            const error = new Error("Invalid local backup path.");
            error.code = "BACKUP_INVALID_PATH";
            throw error;
        }

        backupPath = path.resolve(backup.backup_path);

        if (
            !isInsideDirectory(BACKUP_ROOT_DIR, backupPath) ||
            path.basename(backupPath) !== backup.backup_name
        ) {
            const error = new Error("Invalid backup directory.");
            error.code = "BACKUP_INVALID_PATH";
            throw error;
        }

        const realBackupRoot = await fs.realpath(
            BACKUP_ROOT_DIR
        );

        backupPath = await fs.realpath(backupPath);

        if (
            !isInsideDirectory(realBackupRoot, backupPath) ||
            path.basename(backupPath) !== backup.backup_name
        ) {
            const error = new Error(
                "Backup directory is outside storage."
            );
            error.code = "BACKUP_INVALID_PATH";
            throw error;
        }

        const stat = await fs.stat(backupPath);

        if (!stat.isDirectory()) {
            const error = new Error(
                "Backup path is not a directory."
            );
            error.code = "BACKUP_INVALID_PATH";
            throw error;
        }
    }

    let manifestText;

    if (remote) {
        const manifestData = await storage.downloadObject(
            `${remotePrefix}/${MANIFEST_FILE}`
        );

        try {
            manifestText = manifestData.toString("utf8");
        } finally {
            manifestData.fill(0);
        }
    } else {
        manifestText = await fs.readFile(
            path.join(backupPath, MANIFEST_FILE),
            "utf8"
        );
    }

    let manifest;

    try {
        manifest = JSON.parse(manifestText);
    } catch {
        const error = new Error(
            "Backup manifest is invalid JSON."
        );
        error.code = "BACKUP_MANIFEST_INVALID";
        throw error;
    }

    if (
        !manifest ||
        ![1, 2].includes(manifest.version) ||
        !Array.isArray(manifest.files)
    ) {
        const error = new Error(
            "Unsupported or invalid backup manifest."
        );
        error.code = "BACKUP_MANIFEST_INVALID";
        throw error;
    }

    if (manifest.version === 2) {
        const storedHmac = manifest.hmac;
        const manifestWithoutHmac = { ...manifest };

        delete manifestWithoutHmac.hmac;

        if (
            !verifyManifestHmac(
                manifestWithoutHmac,
                storedHmac
            )
        ) {
            const error = new Error(
                "Backup manifest authentication failed."
            );
            error.code = "BACKUP_INTEGRITY_FAILED";
            throw error;
        }
    }

    const manifestHash = calculateManifestHash(manifest);

    if (!safeHashEquals(backup.backup_hash, manifestHash)) {
        const error = new Error(
            "Backup manifest integrity check failed."
        );
        error.code = "BACKUP_INTEGRITY_FAILED";
        throw error;
    }

    if (
        Number(backup.file_count) !== manifest.files.length
    ) {
        const error = new Error(
            "Backup file count does not match manifest."
        );
        error.code = "BACKUP_INTEGRITY_FAILED";
        throw error;
    }

    let calculatedTotalSize = 0;

    for (const entry of manifest.files) {
        if (
            !entry ||
            !validateVaultFileName(entry.backupFileName) ||
            !Number.isSafeInteger(entry.encryptedSize) ||
            entry.encryptedSize < 0 ||
            !entry.metadata ||
            typeof entry.encryptedSha256 !== "string" ||
            !/^[a-f0-9]{64}$/i.test(entry.encryptedSha256)
        ) {
            const error = new Error(
                "Invalid file entry in backup manifest."
            );
            error.code = "BACKUP_MANIFEST_INVALID";
            throw error;
        }

        let encryptedData;

        try {
            if (remote) {
                encryptedData = await storage.downloadObject(
                    `${remotePrefix}/${entry.backupFileName}`
                );
            } else {
                encryptedData = await readLocalBackupFile(
                    backupPath,
                    entry.backupFileName
                );
            }

            if (
                encryptedData.length !== entry.encryptedSize
            ) {
                const error = new Error(
                    "Backup file size verification failed."
                );
                error.code = "BACKUP_INTEGRITY_FAILED";
                throw error;
            }

            if (
                !safeHashEquals(
                    entry.encryptedSha256,
                    sha256(encryptedData)
                )
            ) {
                const error = new Error(
                    "Encrypted file integrity check failed."
                );
                error.code = "BACKUP_INTEGRITY_FAILED";
                throw error;
            }

            calculatedTotalSize += encryptedData.length;
        } finally {
            if (Buffer.isBuffer(encryptedData)) {
                encryptedData.fill(0);
            }
        }
    }

    if (
        calculatedTotalSize !== Number(backup.total_size)
    ) {
        const error = new Error(
            "Backup total size does not match manifest."
        );
        error.code = "BACKUP_INTEGRITY_FAILED";
        throw error;
    }

    return {
        backupPath,
        manifest,
        remote
    };
}

/*
|--------------------------------------------------------------------------
| CREATE BACKUP
|--------------------------------------------------------------------------
*/

async function createBackup(userId) {
    await ensureDirectories();

    const [vaultFiles] = await pool.execute(
        `
        SELECT
            file_id,
            user_id,
            original_name,
            stored_name,
            mime_type,
            file_size,
            file_hash,
            encryption_version,
            key_version,
            encrypted_dek,
            file_iv,
            file_auth_tag,
            storage_path
        FROM vault_files
        WHERE user_id = ?
        ORDER BY file_id ASC
        `,
        [userId]
    );

    const backupName =
        `backup-${crypto.randomBytes(16).toString("hex")}`;

    const backupPath = path.join(
        BACKUP_ROOT_DIR,
        backupName
    );

    const useTigris = isTigrisEnabled();

    const remotePrefix = `backups/${backupName}`;
    const remoteBackupPath = `tigris://${remotePrefix}`;

    const uploadedKeys = [];
    let databaseInsertAttempted = false;

    // New backups always use manifest version 2.
    getBackupHmacKey();

    await fs.mkdir(backupPath, {
        recursive: false,
        mode: 0o700
    });

    try {
        const realBackupRoot = await fs.realpath(
            BACKUP_ROOT_DIR
        );

        const realBackupPath = await fs.realpath(
            backupPath
        );

        if (
            !isInsideDirectory(
                realBackupRoot,
                realBackupPath
            ) ||
            path.basename(realBackupPath) !== backupName
        ) {
            const error = new Error(
                "Backup directory failed path validation."
            );
            error.code = "BACKUP_INVALID_PATH";
            throw error;
        }

        const realEncryptedRoot = await fs.realpath(
            ENCRYPTED_STORAGE_DIR
        );

        const manifest = {
            version: 2,
            createdAt: new Date().toISOString(),
            files: []
        };

        let totalSize = 0;

        for (const file of vaultFiles) {
            if (!validateVaultFileName(file.stored_name)) {
                const error = new Error(
                    `Invalid stored file name for vault file ${file.file_id}.`
                );
                error.code = "VAULT_FILE_INVALID";
                throw error;
            }

            let encryptedData;

            try {
                if (
                    file.storage_path ===
                    `tigris://vault/${file.stored_name}`
                ) {
                    const objectKey = getRemoteVaultKey(file);

                    encryptedData =
                        await storage.downloadObject(objectKey);
                } else {
                    if (
                        typeof file.storage_path !== "string"
                    ) {
                        const error = new Error(
                            "Vault storage path is invalid."
                        );
                        error.code = "VAULT_FILE_INVALID_PATH";
                        throw error;
                    }

                    const sourcePath = path.resolve(
                        file.storage_path
                    );

                    if (
                        !isInsideDirectory(
                            realEncryptedRoot,
                            sourcePath
                        )
                    ) {
                        const error = new Error(
                            `Vault file is outside encrypted storage: ${file.stored_name}`
                        );
                        error.code = "VAULT_FILE_INVALID_PATH";
                        throw error;
                    }

                    const realSourcePath = await fs.realpath(
                        sourcePath
                    );

                    if (
                        !isInsideDirectory(
                            realEncryptedRoot,
                            realSourcePath
                        ) ||
                        path.basename(realSourcePath) !==
                            file.stored_name
                    ) {
                        const error = new Error(
                            `Unsafe vault file path: ${file.stored_name}`
                        );
                        error.code = "VAULT_FILE_INVALID_PATH";
                        throw error;
                    }

                    const stat = await fs.stat(realSourcePath);

                    if (!stat.isFile()) {
                        const error = new Error(
                            "Vault storage entry is not a regular file."
                        );
                        error.code = "VAULT_FILE_INVALID";
                        throw error;
                    }

                    encryptedData = await fs.readFile(
                        realSourcePath
                    );
                }

                const encryptedSha256 = sha256(encryptedData);

                const destinationPath = path.join(
                    realBackupPath,
                    file.stored_name
                );

                await fs.writeFile(
                    destinationPath,
                    encryptedData,
                    {
                        flag: "wx",
                        mode: 0o600
                    }
                );

                const copiedData = await fs.readFile(
                    destinationPath
                );

                try {
                    if (
                        copiedData.length !== encryptedData.length ||
                        !safeHashEquals(
                            encryptedSha256,
                            sha256(copiedData)
                        )
                    ) {
                        const error = new Error(
                            `Backup copy verification failed: ${file.stored_name}`
                        );
                        error.code = "BACKUP_INTEGRITY_FAILED";
                        throw error;
                    }

                    manifest.files.push({
                        backupFileName: file.stored_name,
                        encryptedSize: copiedData.length,
                        encryptedSha256,
                        metadata: {
                            originalFileId: String(file.file_id),
                            originalName: file.original_name,
                            mimeType: file.mime_type,
                            fileSize: Number(file.file_size),
                            fileHash: file.file_hash,
                            encryptionVersion:
                                file.encryption_version,
                            keyVersion: Number(file.key_version),
                            encryptedDek: file.encrypted_dek,
                            fileIv: file.file_iv,
                            fileAuthTag: file.file_auth_tag
                        }
                    });

                    totalSize += copiedData.length;
                } finally {
                    copiedData.fill(0);
                }
            } finally {
                if (Buffer.isBuffer(encryptedData)) {
                    encryptedData.fill(0);
                }
            }
        }

        manifest.hmac = calculateManifestHmac(manifest);

        const manifestText = JSON.stringify(
            manifest,
            null,
            2
        );

        await fs.writeFile(
            path.join(realBackupPath, MANIFEST_FILE),
            manifestText,
            {
                flag: "wx",
                encoding: "utf8",
                mode: 0o600
            }
        );

        const backupHash = calculateManifestHash(manifest);

        const temporaryBackupRecord = {
            backup_name: backupName,
            backup_path: realBackupPath,
            backup_hash: backupHash,
            file_count: manifest.files.length,
            total_size: totalSize
        };

        // Verify local staging before any remote upload.
        await readAndVerifyBackup(temporaryBackupRecord);

        let databaseBackupPath = realBackupPath;

        if (useTigris) {
            for (const entry of manifest.files) {
                const objectKey =
                    `${remotePrefix}/${entry.backupFileName}`;

                const data = await fs.readFile(
                    path.join(
                        realBackupPath,
                        entry.backupFileName
                    )
                );

                try {
                    // Register key before upload because a failed
                    // network response may still mean the object exists.
                    uploadedKeys.push(objectKey);

                    await storage.uploadObject(
                        objectKey,
                        data,
                        "application/octet-stream"
                    );
                } finally {
                    data.fill(0);
                }
            }

            const manifestKey =
                `${remotePrefix}/${MANIFEST_FILE}`;

            const manifestBuffer = Buffer.from(
                manifestText,
                "utf8"
            );

            try {
                uploadedKeys.push(manifestKey);

                await storage.uploadObject(
                    manifestKey,
                    manifestBuffer,
                    "application/json"
                );
            } finally {
                manifestBuffer.fill(0);
            }

            const remoteRecord = {
                backup_name: backupName,
                backup_path: remoteBackupPath,
                backup_hash: backupHash,
                file_count: manifest.files.length,
                total_size: totalSize
            };

            // Verify every remote object before registering the backup.
            await readAndVerifyBackup(remoteRecord);

            databaseBackupPath = remoteBackupPath;
        }

        databaseInsertAttempted = true;

        await pool.execute(
            `
            INSERT INTO backups
            (
                user_id,
                backup_name,
                backup_path,
                file_count,
                total_size,
                backup_hash,
                status
            )
            VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED')
            `,
            [
                userId,
                backupName,
                databaseBackupPath,
                manifest.files.length,
                totalSize,
                backupHash
            ]
        );

        return {
            backupName,
            fileCount: manifest.files.length,
            totalSize,
            backupHash,
            integrity: "VERIFIED",
            storage: useTigris ? "TIGRIS" : "LOCAL"
        };

    } catch (error) {
        // INSERT outcome may be uncertain. Preserve files for recovery.
        if (databaseInsertAttempted) {
            error.code = "BACKUP_CREATE_RECOVERY_REQUIRED";
            error.backupName = backupName;
            error.cleanupRequired = true;

            console.error(
                "BACKUP CREATION RECOVERY REQUIRED:",
                {
                    backupName,
                    originalError: error.message,
                    uploadedKeys
                }
            );

            throw error;
        }

        if (uploadedKeys.length > 0) {
            try {
                await storage.deleteObjects(uploadedKeys);
            } catch (cleanupError) {
                console.error(
                    "REMOTE BACKUP CLEANUP ERROR:",
                    {
                        backupName,
                        originalError: error.message,
                        cleanupError: cleanupError.message
                    }
                );

                error.cleanupRequired = true;
                error.backupName = backupName;
            }
        }

        try {
            await fs.rm(backupPath, {
                recursive: true,
                force: true
            });
        } catch (cleanupError) {
            console.error(
                "LOCAL BACKUP CLEANUP ERROR:",
                cleanupError
            );

            error.cleanupRequired = true;
            error.backupName = backupName;
        }

        throw error;
    }
}

/*
|--------------------------------------------------------------------------
| LIST BACKUPS
|--------------------------------------------------------------------------
*/

async function listBackups(userId) {
    const [rows] = await pool.execute(
        `
        SELECT
            backup_id,
            backup_name,
            file_count,
            total_size,
            backup_hash,
            status,
            created_at,
            updated_at
        FROM backups
        WHERE user_id = ?
        ORDER BY backup_id DESC
        `,
        [userId]
    );

    return rows;
}

/*
|--------------------------------------------------------------------------
| VERIFY BACKUP
|--------------------------------------------------------------------------
*/

async function verifyBackup(userId, backupId) {
    const [rows] = await pool.execute(
        `
        SELECT
            backup_id,
            user_id,
            backup_name,
            backup_path,
            file_count,
            total_size,
            backup_hash,
            status
        FROM backups
        WHERE backup_id = ?
          AND user_id = ?
        LIMIT 1
        `,
        [backupId, userId]
    );

    if (
        rows.length === 0 ||
        rows[0].status !== "COMPLETED"
    ) {
        const error = new Error("Backup not found.");
        error.code = "BACKUP_NOT_FOUND";
        throw error;
    }

    await readAndVerifyBackup(rows[0]);

    return {
        backupId: rows[0].backup_id,
        fileCount: Number(rows[0].file_count),
        totalSize: Number(rows[0].total_size),
        integrity: "VERIFIED"
    };
}

/*
|--------------------------------------------------------------------------
| RESTORE BACKUP
|--------------------------------------------------------------------------
| Supports restoring local or Tigris backups to either backend.
| Existing exact files are detected to avoid duplicate restores.
|--------------------------------------------------------------------------
*/

async function restoreBackup(userId, backupId) {
    await ensureDirectories();

    const [rows] = await pool.execute(
        `
        SELECT
            backup_id,
            user_id,
            backup_name,
            backup_path,
            file_count,
            total_size,
            backup_hash,
            status
        FROM backups
        WHERE backup_id = ?
          AND user_id = ?
        LIMIT 1
        `,
        [backupId, userId]
    );

    if (
        rows.length === 0 ||
        rows[0].status !== "COMPLETED"
    ) {
        const error = new Error("Backup not found.");
        error.code = "BACKUP_NOT_FOUND";
        throw error;
    }

    const backup = rows[0];

    const {
        backupPath,
        manifest,
        remote: remoteBackup
    } = await readAndVerifyBackup(backup);

    const remoteBackupPrefix = remoteBackup
        ? getRemoteBackupPrefix(backup)
        : null;

    const useTigris = isTigrisEnabled();

    // Always resolve local storage root. A Tigris restore may still
    // need to inspect existing local vault files.
    const realEncryptedRoot = await fs.realpath(
        ENCRYPTED_STORAGE_DIR
    );

    const connection = await pool.getConnection();

    const createdPaths = [];
    const createdRemoteKeys = [];

    let commitAttempted = false;
    let rollbackSucceeded = false;

    let restoredCount = 0;
    let skippedCount = 0;

    try {
        await connection.beginTransaction();

        const [lockedBackups] = await connection.execute(
            `
            SELECT backup_id
            FROM backups
            WHERE backup_id = ?
              AND user_id = ?
              AND status = 'COMPLETED'
            FOR UPDATE
            `,
            [backupId, userId]
        );

        if (lockedBackups.length === 0) {
            const error = new Error(
                "Backup is no longer available."
            );
            error.code = "BACKUP_NOT_FOUND";
            throw error;
        }

        for (const entry of manifest.files) {
            let encryptedData = null;

            try {
                const metadata = entry.metadata;

                validateBackupMetadata(metadata);

                if (remoteBackup) {
                    encryptedData =
                        await storage.downloadObject(
                            `${remoteBackupPrefix}/${entry.backupFileName}`
                        );
                } else {
                    encryptedData = await readLocalBackupFile(
                        backupPath,
                        entry.backupFileName
                    );
                }

                if (
                    encryptedData.length !== entry.encryptedSize ||
                    !safeHashEquals(
                        entry.encryptedSha256,
                        sha256(encryptedData)
                    )
                ) {
                    const error = new Error(
                        "Backup encrypted file integrity check failed."
                    );
                    error.code = "BACKUP_INTEGRITY_FAILED";
                    throw error;
                }

                const [trackedItems] = await connection.execute(
                    `
                    SELECT restored_file_id
                    FROM backup_restore_items
                    WHERE user_id = ?
                      AND backup_id = ?
                      AND original_file_id = ?
                    LIMIT 1
                    FOR UPDATE
                    `,
                    [
                        userId,
                        backupId,
                        metadata.originalFileId
                    ]
                );

                if (
                    trackedItems.length > 0 &&
                    trackedItems[0].restored_file_id !== null
                ) {
                    skippedCount += 1;
                    continue;
                }

                const [candidates] = await connection.execute(
                    `
                    SELECT
                        file_id,
                        stored_name,
                        storage_path
                    FROM vault_files
                    WHERE user_id = ?
                      AND original_name = ?
                      AND mime_type <=> ?
                      AND file_size = ?
                      AND file_hash = ?
                      AND encryption_version = ?
                      AND key_version = ?
                      AND encrypted_dek = ?
                      AND file_iv = ?
                      AND file_auth_tag = ?
                    `,
                    [
                        userId,
                        metadata.originalName,
                        metadata.mimeType,
                        metadata.fileSize,
                        metadata.fileHash,
                        metadata.encryptionVersion,
                        metadata.keyVersion,
                        metadata.encryptedDek,
                        metadata.fileIv,
                        metadata.fileAuthTag
                    ]
                );

                let matchingFileId = null;

                for (const candidate of candidates) {
                    let existingEncryptedData = null;

                    try {
                        if (
                            typeof candidate.storage_path === "string" &&
                            candidate.storage_path.startsWith(
                                "tigris://vault/"
                            )
                        ) {
                            const objectKey =
                                getRemoteVaultKey(candidate);

                            existingEncryptedData =
                                await storage.downloadObject(
                                    objectKey
                                );
                        } else {
                            if (
                                typeof candidate.storage_path !==
                                "string"
                            ) {
                                continue;
                            }

                            const candidatePath = path.resolve(
                                candidate.storage_path
                            );

                            if (
                                !isInsideDirectory(
                                    realEncryptedRoot,
                                    candidatePath
                                )
                            ) {
                                continue;
                            }

                            const realCandidatePath =
                                await fs.realpath(candidatePath);

                            if (
                                !isInsideDirectory(
                                    realEncryptedRoot,
                                    realCandidatePath
                                ) ||
                                path.basename(realCandidatePath) !==
                                    candidate.stored_name
                            ) {
                                continue;
                            }

                            const stat = await fs.stat(
                                realCandidatePath
                            );

                            if (!stat.isFile()) {
                                continue;
                            }

                            existingEncryptedData =
                                await fs.readFile(
                                    realCandidatePath
                                );
                        }

                        if (
                            safeHashEquals(
                                entry.encryptedSha256,
                                sha256(existingEncryptedData)
                            )
                        ) {
                            matchingFileId = candidate.file_id;
                            break;
                        }
                    } catch (candidateError) {
                        if (
                            candidateError.code !== "ENOENT" &&
                            candidateError.code !== "ENOTDIR"
                        ) {
                            console.warn(
                                "Could not verify an existing vault file:",
                                candidateError.message
                            );
                        }
                    } finally {
                        if (
                            Buffer.isBuffer(existingEncryptedData)
                        ) {
                            existingEncryptedData.fill(0);
                        }
                    }
                }

                if (matchingFileId !== null) {
                    if (trackedItems.length > 0) {
                        await connection.execute(
                            `
                            UPDATE backup_restore_items
                            SET restored_file_id = ?
                            WHERE user_id = ?
                              AND backup_id = ?
                              AND original_file_id = ?
                            `,
                            [
                                matchingFileId,
                                userId,
                                backupId,
                                metadata.originalFileId
                            ]
                        );
                    } else {
                        await connection.execute(
                            `
                            INSERT INTO backup_restore_items
                            (
                                user_id,
                                backup_id,
                                original_file_id,
                                restored_file_id
                            )
                            VALUES (?, ?, ?, ?)
                            `,
                            [
                                userId,
                                backupId,
                                metadata.originalFileId,
                                matchingFileId
                            ]
                        );
                    }

                    skippedCount += 1;
                    continue;
                }

                const storedName =
                    `${crypto.randomUUID()}.vault`;

                let storagePath;

                if (useTigris) {
                    const objectKey = `vault/${storedName}`;

                    // Track before upload to handle uncertain responses.
                    createdRemoteKeys.push(objectKey);

                    await storage.uploadObject(
                        objectKey,
                        encryptedData,
                        "application/octet-stream"
                    );

                    const uploadedMetadata =
                        await storage.getObjectMetadata(objectKey);

                    if (
                        !uploadedMetadata ||
                        uploadedMetadata.ContentLength !==
                            encryptedData.length
                    ) {
                        const error = new Error(
                            "Restored file upload verification failed."
                        );
                        error.code = "RESTORE_UPLOAD_FAILED";
                        throw error;
                    }

                    const downloadedVerification =
                        await storage.downloadObject(objectKey);

                    try {
                        if (
                            downloadedVerification.length !==
                                encryptedData.length ||
                            !safeHashEquals(
                                entry.encryptedSha256,
                                sha256(downloadedVerification)
                            )
                        ) {
                            const error = new Error(
                                "Restored remote file integrity verification failed."
                            );
                            error.code = "RESTORE_UPLOAD_FAILED";
                            throw error;
                        }
                    } finally {
                        downloadedVerification.fill(0);
                    }

                    storagePath = `tigris://${objectKey}`;
                } else {
                    const destinationPath = path.join(
                        realEncryptedRoot,
                        storedName
                    );

                    if (
                        !isInsideDirectory(
                            realEncryptedRoot,
                            destinationPath
                        )
                    ) {
                        const error = new Error(
                            "Unsafe restore destination."
                        );
                        error.code = "VAULT_FILE_INVALID_PATH";
                        throw error;
                    }

                    // Register before writing so rollback can remove
                    // a partially written file if necessary.
                    createdPaths.push(destinationPath);

                    await fs.writeFile(
                        destinationPath,
                        encryptedData,
                        {
                            flag: "wx",
                            mode: 0o600
                        }
                    );

                    const realDestinationPath =
                        await fs.realpath(destinationPath);

                    if (
                        !isInsideDirectory(
                            realEncryptedRoot,
                            realDestinationPath
                        )
                    ) {
                        const error = new Error(
                            "Restored file path validation failed."
                        );
                        error.code = "VAULT_FILE_INVALID_PATH";
                        throw error;
                    }

                    storagePath = realDestinationPath;
                }

                const [insertResult] =
                    await connection.execute(
                        `
                        INSERT INTO vault_files
                        (
                            user_id,
                            original_name,
                            stored_name,
                            mime_type,
                            file_size,
                            file_hash,
                            encryption_version,
                            key_version,
                            encrypted_dek,
                            file_iv,
                            file_auth_tag,
                            storage_path
                        )
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        `,
                        [
                            userId,
                            metadata.originalName,
                            storedName,
                            metadata.mimeType,
                            metadata.fileSize,
                            metadata.fileHash,
                            metadata.encryptionVersion,
                            metadata.keyVersion,
                            metadata.encryptedDek,
                            metadata.fileIv,
                            metadata.fileAuthTag,
                            storagePath
                        ]
                    );

                const restoredFileId = insertResult.insertId;

                if (trackedItems.length > 0) {
                    await connection.execute(
                        `
                        UPDATE backup_restore_items
                        SET restored_file_id = ?
                        WHERE user_id = ?
                          AND backup_id = ?
                          AND original_file_id = ?
                        `,
                        [
                            restoredFileId,
                            userId,
                            backupId,
                            metadata.originalFileId
                        ]
                    );
                } else {
                    await connection.execute(
                        `
                        INSERT INTO backup_restore_items
                        (
                            user_id,
                            backup_id,
                            original_file_id,
                            restored_file_id
                        )
                        VALUES (?, ?, ?, ?)
                        `,
                        [
                            userId,
                            backupId,
                            metadata.originalFileId,
                            restoredFileId
                        ]
                    );
                }

                restoredCount += 1;

            } finally {
                if (Buffer.isBuffer(encryptedData)) {
                    encryptedData.fill(0);
                }
            }
        }

        commitAttempted = true;

        await connection.commit();

        return {
            backupId,
            restoredCount,
            skippedCount,
            integrity: "VERIFIED",
            message:
                restoredCount === 0
                    ? "No new files restored; matching files were already present."
                    : "Backup restored successfully."
        };

    } catch (error) {
        if (!commitAttempted) {
            try {
                await connection.rollback();
                rollbackSucceeded = true;
            } catch (rollbackError) {
                console.error(
                    "RESTORE ROLLBACK ERROR:",
                    rollbackError
                );
            }
        }

        if (!commitAttempted && rollbackSucceeded) {
            for (const filePath of createdPaths) {
                try {
                    await fs.rm(filePath, {
                        force: true
                    });
                } catch (cleanupError) {
                    console.error(
                        "RESTORE FILE CLEANUP ERROR:",
                        cleanupError
                    );
                    error.cleanupRequired = true;
                }
            }

            for (const objectKey of createdRemoteKeys) {
                try {
                    await storage.deleteObject(objectKey);
                } catch (cleanupError) {
                    console.error(
                        "RESTORE REMOTE FILE CLEANUP ERROR:",
                        cleanupError
                    );
                    error.cleanupRequired = true;
                }
            }
        } else {
            error.code =
                "BACKUP_RESTORE_RECOVERY_REQUIRED";

            console.error(
                "RESTORE RECOVERY REQUIRED:",
                {
                    backupId,
                    createdPaths,
                    createdRemoteKeys,
                    originalError: error.message
                }
            );
        }

        throw error;

    } finally {
        connection.release();
    }
}

/*
|--------------------------------------------------------------------------
| DELETE BACKUP
|--------------------------------------------------------------------------
| Local backups use quarantine + database transaction.
| Tigris backups are deleted only after DB status is committed.
|--------------------------------------------------------------------------
*/

async function deleteBackup(userId, backupId) {
    const connection = await pool.getConnection();

    let backupPath = null;
    let quarantinePath = null;
    let remoteBackupPrefix = null;

    let transactionStarted = false;
    let directoryQuarantined = false;
    let transactionCommitted = false;
    let isRemote = false;

    try {
        await connection.beginTransaction();
        transactionStarted = true;

        const [rows] = await connection.execute(
            `
            SELECT
                backup_id,
                backup_name,
                backup_path,
                status
            FROM backups
            WHERE backup_id = ?
              AND user_id = ?
            LIMIT 1
            FOR UPDATE
            `,
            [backupId, userId]
        );

        if (
            rows.length === 0 ||
            rows[0].status !== "COMPLETED"
        ) {
            const error = new Error("Backup not found.");
            error.code = "BACKUP_NOT_FOUND";
            throw error;
        }

        const backup = rows[0];

        isRemote = isRemoteBackup(backup);

        if (isRemote) {
            remoteBackupPrefix =
                getRemoteBackupPrefix(backup);
        } else {
            if (typeof backup.backup_path !== "string") {
                const error = new Error(
                    "Invalid local backup path."
                );
                error.code = "BACKUP_INVALID_PATH";
                throw error;
            }

            backupPath = path.resolve(
                backup.backup_path
            );

            if (
                !isInsideDirectory(
                    BACKUP_ROOT_DIR,
                    backupPath
                ) ||
                path.basename(backupPath) !==
                    backup.backup_name ||
                !BACKUP_NAME_PATTERN.test(
                    backup.backup_name
                )
            ) {
                const error = new Error(
                    "Invalid backup directory."
                );
                error.code = "BACKUP_INVALID_PATH";
                throw error;
            }

            const realBackupRoot = await fs.realpath(
                BACKUP_ROOT_DIR
            );

            const realBackupPath = await fs.realpath(
                backupPath
            );

            if (
                !isInsideDirectory(
                    realBackupRoot,
                    realBackupPath
                ) ||
                path.basename(realBackupPath) !==
                    backup.backup_name
            ) {
                const error = new Error(
                    "Backup directory is outside storage."
                );
                error.code = "BACKUP_INVALID_PATH";
                throw error;
            }

            const stat = await fs.stat(realBackupPath);

            if (!stat.isDirectory()) {
                const error = new Error(
                    "Backup path is not a directory."
                );
                error.code = "BACKUP_INVALID_PATH";
                throw error;
            }

            backupPath = realBackupPath;

            quarantinePath = path.join(
                realBackupRoot,
                `.deleting-${backup.backup_id}-${crypto.randomBytes(12).toString("hex")}`
            );

            await fs.rename(
                backupPath,
                quarantinePath
            );

            directoryQuarantined = true;
        }

        const [result] = await connection.execute(
            `
            UPDATE backups
            SET status = 'DELETED',
                updated_at = CURRENT_TIMESTAMP
            WHERE backup_id = ?
              AND user_id = ?
              AND status = 'COMPLETED'
            `,
            [backupId, userId]
        );

        if (result.affectedRows !== 1) {
            const error = new Error(
                "Backup status could not be updated."
            );
            error.code = "BACKUP_STATUS_UPDATE_FAILED";
            throw error;
        }

        await connection.commit();

        transactionCommitted = true;
        transactionStarted = false;

    } catch (error) {
        if (transactionStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error(
                    "BACKUP DELETE DATABASE ROLLBACK ERROR:",
                    rollbackError
                );
            }
        }

        if (
            directoryQuarantined &&
            !transactionCommitted
        ) {
            try {
                await fs.rename(
                    quarantinePath,
                    backupPath
                );

                directoryQuarantined = false;
            } catch (recoveryError) {
                console.error(
                    "BACKUP DELETE FILE RECOVERY ERROR:",
                    recoveryError
                );

                error.code =
                    "BACKUP_DELETE_RECOVERY_REQUIRED";

                error.message =
                    "Backup deletion could not be completed safely. " +
                    "The temporary backup directory may require recovery.";
            }
        }

        throw error;

    } finally {
        connection.release();
    }

    // Remote deletion happens only after the DB commit.
    if (isRemote && transactionCommitted) {
        try {
            const objects = await storage.listObjects(
                remoteBackupPrefix
            );

            const requiredPrefix =
                `${remoteBackupPrefix}/`;

            const keys = objects
                .map((item) => item.key)
                .filter(
                    (key) =>
                        typeof key === "string" &&
                        key.startsWith(requiredPrefix)
                );

            if (keys.length > 0) {
                await storage.deleteObjects(keys);
            }

        } catch (cleanupError) {
            console.error(
                "REMOTE BACKUP DELETE CLEANUP ERROR:",
                cleanupError
            );

            const error = new Error(
                "Backup is marked DELETED, but Tigris cleanup failed. " +
                "Remote storage cleanup is required."
            );

            error.code =
                "BACKUP_REMOTE_CLEANUP_FAILED";

            throw error;
        }
    }

    if (
        directoryQuarantined &&
        transactionCommitted
    ) {
        try {
            await fs.rm(quarantinePath, {
                recursive: true,
                force: false
            });

            directoryQuarantined = false;

        } catch (cleanupError) {
            console.error(
                "BACKUP DELETE CLEANUP ERROR:",
                cleanupError
            );

            const error = new Error(
                "Backup is marked DELETED, but local cleanup failed. " +
                "Manual storage cleanup may be required."
            );

            error.code =
                "BACKUP_FILES_CLEANUP_FAILED";

            throw error;
        }
    }

    return {
        backupId,
        message: "Backup deleted successfully."
    };
}

module.exports = {
    createBackup,
    listBackups,
    verifyBackup,
    restoreBackup,
    deleteBackup
};
