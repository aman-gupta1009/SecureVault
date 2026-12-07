
const {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    DeleteObjectCommand,
    ListObjectsV2Command,
    DeleteObjectsCommand
} = require("@aws-sdk/client-s3");

const crypto = require("crypto");

const requiredEnv = [
    "TIGRIS_ACCESS_KEY_ID",
    "TIGRIS_SECRET_ACCESS_KEY",
    "TIGRIS_ENDPOINT",
    "TIGRIS_BUCKET"
];

for (const key of requiredEnv) {
    if (!process.env[key]) {
        throw new Error(`Missing required storage configuration: ${key}`);
    }
}

const s3 = new S3Client({
    endpoint: process.env.TIGRIS_ENDPOINT,
    region: "auto",
    credentials: {
        accessKeyId: process.env.TIGRIS_ACCESS_KEY_ID,
        secretAccessKey: process.env.TIGRIS_SECRET_ACCESS_KEY
    },
    forcePathStyle: true
});

const BUCKET = process.env.TIGRIS_BUCKET;

function validateObjectKey(key) {
    if (
        typeof key !== "string" ||
        !key ||
        key.startsWith("/") ||
        key.includes("\\") ||
        key.split("/").some(part => !part || part === "." || part === "..")
    ) {
        throw new Error("Invalid storage object key");
    }

    return key;
}

async function uploadObject(key, body, contentType = "application/octet-stream") {
    validateObjectKey(key);

    if (!Buffer.isBuffer(body)) {
        throw new TypeError("Storage upload body must be a Buffer");
    }

    await s3.send(new PutObjectCommand({
        Bucket: BUCKET,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: body.length
    }));

    return {
        key,
        size: body.length,
        sha256: crypto.createHash("sha256").update(body).digest("hex")
    };
}

async function downloadObject(key) {
    validateObjectKey(key);

    const response = await s3.send(new GetObjectCommand({
        Bucket: BUCKET,
        Key: key
    }));

    if (!response.Body) {
        throw new Error("Storage object has no response body");
    }

    return Buffer.from(await response.Body.transformToByteArray());
}

async function getObjectMetadata(key) {
    validateObjectKey(key);

    const response = await s3.send(new HeadObjectCommand({
        Bucket: BUCKET,
        Key: key
    }));

    return {
        size: response.ContentLength,
        contentType: response.ContentType,
        etag: response.ETag
    };
}

async function deleteObject(key) {
    validateObjectKey(key);

    await s3.send(new DeleteObjectCommand({
        Bucket: BUCKET,
        Key: key
    }));

    return true;
}

async function objectExists(key) {
    try {
        await getObjectMetadata(key);
        return true;
    } catch (error) {
        if (
            error.name === "NotFound" ||
            error.name === "NoSuchKey" ||
            error.$metadata?.httpStatusCode === 404
        ) {
            return false;
        }

        throw error;
    }
}

async function listObjects(prefix) {
    if (
        typeof prefix !== "string" ||
        !prefix ||
        prefix.startsWith("/") ||
        prefix.includes("\\") ||
        prefix.split("/").some(part => !part || part === "." || part === "..")
    ) {
        throw new Error("Invalid storage prefix");
    }

    const objects = [];
    let continuationToken;

    do {
        const response = await s3.send(new ListObjectsV2Command({
            Bucket: BUCKET,
            Prefix: prefix,
            ContinuationToken: continuationToken
        }));

        for (const item of response.Contents || []) {
            objects.push({
                key: item.Key,
                size: item.Size,
                lastModified: item.LastModified
            });
        }

        continuationToken = response.IsTruncated
            ? response.NextContinuationToken
            : undefined;
    } while (continuationToken);

    return objects;
}

async function deleteObjects(keys) {
    if (!Array.isArray(keys) || keys.length === 0) {
        return { deleted: 0 };
    }

    const validated = keys.map(validateObjectKey);
    let deleted = 0;

    for (let i = 0; i < validated.length; i += 1000) {
        const batch = validated.slice(i, i + 1000);

        const response = await s3.send(new DeleteObjectsCommand({
            Bucket: BUCKET,
            Delete: {
                Objects: batch.map(Key => ({ Key })),
                Quiet: true
            }
        }));

        if (response.Errors?.length) {
            throw new Error(
                `Storage deletion failed for ${response.Errors.length} object(s)`
            );
        }

        deleted += batch.length;
    }

    return { deleted };
}

module.exports = {
    uploadObject,
    downloadObject,
    getObjectMetadata,
    deleteObject,
    objectExists,
    listObjects,
    deleteObjects
};
