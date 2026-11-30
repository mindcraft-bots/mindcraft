import { Viewer } from 'prismarine-viewer/viewer/lib/viewer.js';
import { WorldView } from 'prismarine-viewer/viewer/lib/worldView.js';
import { getBufferFromStream } from 'prismarine-viewer/viewer/lib/simpleUtils.js';
import { getVersion, supportedVersions } from 'prismarine-viewer/viewer/lib/version.js';

import THREE from 'three';
import { createCanvas } from 'node-canvas-webgl/lib/index.js';
import fs from 'fs/promises';
import { Vec3 } from 'vec3';
import { EventEmitter } from 'events';

import worker_threads from 'worker_threads';
global.Worker = worker_threads.Worker;
// the viewer's entity models use THREE as a global, the way its browser bundle provides it
global.THREE = THREE;


export class Camera extends EventEmitter {
    constructor (bot, fp, viewDistance = 12) {
        super();
        this.bot = bot;
        this.fp = fp;
        this.viewDistance = viewDistance; // in chunks. memory grows with its square
        this.width = 800;
        this.height = 512;
        this.canvas = createCanvas(this.width, this.height);
        this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas });
        // each meshing worker keeps its own copy of the world and block data, about 350 MB, so use one
        this.viewer = new Viewer(this.renderer, 1);
        this.ready = false;
        this.closed = false;
        this.error = null;
        // the viewer starts a tween for every move of every entity, and only viewer.update() ends and frees them.
        // render() calls it, but with nobody watching the view nothing renders, and the tweens pile up until the
        // process is out of memory (about 30 MB a minute standing in the open, far more among mobs)
        this.tween_timer = setInterval(() => this.viewer.update(), 250);
        this.tween_timer.unref?.();
        this._init().then(() => {
            if (this.closed) return;
            this.ready = true;
            this.emit('ready');
        }).catch((err) => {
            this.error = err;
            console.warn('Camera failed to start:', err);
        });
    }

    /** Stops following the bot and frees the worker and renderer. The camera can't be used after. */
    close() {
        if (this.closed) return;
        this.closed = true;
        this.ready = false;
        clearInterval(this.tween_timer);
        this.viewer.update();
        try { this.worldView?.removeListenersFromBot(this.bot); } catch { /* it never finished starting */ }
        for (const worker of this.viewer.world.workers) worker.terminate();
        // renderer.dispose() needs a browser window in node, so free the headless GL context directly
        try { this.renderer.getContext().getExtension('STACKGL_destroy_context')?.destroy(); }
        catch (err) { console.warn('Could not free the camera\'s GL context:', err.message); }
    }
  
    async _init () {
        const botPos = this.bot.entity.position;
        const center = new Vec3(botPos.x, botPos.y+this.bot.entity.height, botPos.z);
        // prismarine-viewer only has block models and textures for some versions, so use the closest set it has.
        // chunks still have to be decoded with the real version, or block state ids map to the wrong blocks.
        const assetVersion = getVersion(this.bot.version) ?? supportedVersions[supportedVersions.length - 1];
        this.viewer.setVersion(assetVersion);
        if (assetVersion !== this.bot.version) {
            for (const worker of this.viewer.world.workers) {
                worker.postMessage({ type: 'version', version: this.bot.version });
            }
        }
        // Load world
        const worldView = new WorldView(this.bot.world, this.viewDistance, center);
        this.worldView = worldView;
        this.viewer.listen(worldView);
        worldView.listenToBot(this.bot);
        await worldView.init(center);
    }
  
    /**
     * Renders what the bot sees.
     * @param {number} quality - JPEG quality, 0 to 1.
     * @returns {Promise<Buffer>} the picture as a JPEG.
     */
    async render(quality = 1) {
        const center = new Vec3(this.bot.entity.position.x, this.bot.entity.position.y+this.bot.entity.height, this.bot.entity.position.z);
        this.viewer.camera.position.set(center.x, center.y, center.z);
        await this.worldView.updatePosition(center);
        this.viewer.setFirstPersonCamera(this.bot.entity.position, this.bot.entity.yaw, this.bot.entity.pitch);
        this.viewer.update();
        this.renderer.render(this.viewer.scene, this.viewer.camera);

        const imageStream = this.canvas.createJPEGStream({
            bufsize: 4096,
            quality,
            progressive: false
        });
        return await getBufferFromStream(imageStream);
    }

    async capture() {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `screenshot_${timestamp}`;

        const buf = await this.render();
        await this._ensureScreenshotDirectory();
        await fs.writeFile(`${this.fp}/${filename}.jpg`, buf);
        console.log('saved', filename);
        return filename;
    }

    async _ensureScreenshotDirectory() {
        let stats;
        try {
            stats = await fs.stat(this.fp);
        } catch (e) {
            if (!stats?.isDirectory()) {
                await fs.mkdir(this.fp);
            }
        }
    }
}
  
