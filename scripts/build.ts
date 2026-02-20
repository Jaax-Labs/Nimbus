import { spawnSync } from "bun";
import os from "os";

const targets = [
    { target: "bun-darwin-arm64", outfile: "freerouter-mac" },
    { target: "bun-linux-x64", outfile: "freerouter-linux" },
    { target: "bun-windows-x64", outfile: "freerouter.exe" },
];

console.log("🚀 Starting FreeRouter cross-platform build...");

for (const { target, outfile } of targets) {
    console.log(`📦 Building for ${target}...`);

    const result = spawnSync([
        "bun",
        "build",
        "--compile",
        "--target",
        target,
        "src/server.ts",
        "--outfile",
        `dist/${outfile}`,
    ]);

    if (result.success) {
        console.log(`✅ Successfully built ${outfile}`);
    } else {
        console.error(`❌ Failed to build ${outfile}`);
        console.error(result.stderr.toString());
    }
}

console.log("\n✨ All builds complete! Check the 'dist' folder.");
