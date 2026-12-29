const fs = require("fs");
const path = require("path");

/**
 * Create a ZIP archive from a directory using archiver v8 (ESM).
 */
async function createZipArchive(sourceDir, outputZipPath) {
    if (!fs.existsSync(sourceDir)) {
        throw new Error(`Source directory not found: ${sourceDir}`);
    }

    const { ZipArchive } = await import("archiver");

    fs.mkdirSync(path.dirname(outputZipPath), { recursive: true });

    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(outputZipPath);
        const archive = new ZipArchive({
            zlib: { level: 9 },
        });

        output.on("close", () => {
            resolve({
                zipPath: outputZipPath,
                filename: path.basename(outputZipPath),
                sizeBytes: archive.pointer(),
            });
        });

        output.on("error", reject);
        archive.on("error", reject);

        archive.pipe(output);
        archive.directory(sourceDir, false);
        archive.finalize();
    });
}

module.exports = {
    createZipArchive,
};
