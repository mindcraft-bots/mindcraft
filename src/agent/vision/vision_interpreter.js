import { Vec3 } from 'vec3';
import { Camera } from "./camera.js";
import fs from 'fs';

const VIEW_IDLE_MS = 10000; // the view's camera stops this long after the last frame was asked for

export class VisionInterpreter {
    constructor(agent, allow_vision) {
        this.agent = agent;
        this.allow_vision = allow_vision;
        this.fp = './bots/'+agent.name+'/screenshots/';
        this.camera = null;
        this.camera_error = null;
        this.last_view_request = 0;
        // vision needs the camera ready whenever the model looks. otherwise it only runs while someone watches the
        // view in the MindServer page, since while rendering it takes about a core of CPU and 700 MB of memory
        if (allow_vision)
            this.startCamera();
        this.idle_check = setInterval(() => {
            if (!this.allow_vision && this.camera && Date.now() - this.last_view_request > VIEW_IDLE_MS)
                this.stopCamera();
        }, VIEW_IDLE_MS / 2);
    }

    startCamera() {
        console.log('Starting camera.');
        try {
            // the view in the page is small, so it sees less far than vision does, for a quarter of the memory
            this.camera = new Camera(this.agent.bot, this.fp, this.allow_vision ? 12 : 6);
            this.camera_error = null;
        } catch (err) {
            this.camera_error = err;
            console.warn('Could not start the camera:', err);
        }
    }

    stopCamera() {
        this.camera?.close();
        this.camera = null;
        console.log('Camera stopped, nothing is watching the view.');
    }

    /**
     * A picture of what the bot sees, for the view in the MindServer page. Starts the camera if it isn't running.
     * @returns {Promise<{frame?: Buffer, status?: string}>} a JPEG frame, or why there is none.
     */
    async getViewFrame() {
        this.last_view_request = Date.now();
        if (!this.camera && !this.camera_error) this.startCamera();
        const error = this.camera_error ?? this.camera?.error;
        if (error) return { status: `view failed: ${error.message ?? error}` };
        if (!this.camera?.ready) return { status: 'view loading' };
        return { frame: await this.camera.render(0.7) };
    }

    async lookAtPlayer(player_name, direction) {
        if (!this.allow_vision || !this.agent.prompter.vision_model.sendVisionRequest) {
            return "Vision is disabled. Use other methods to describe the environment.";
        }
        let result = "";
        const bot = this.agent.bot;
        const player = bot.players[player_name]?.entity;
        if (!player) {
            return `Could not find player ${player_name}`;
        }

        let filename;
        if (direction === 'with') {
            await bot.look(player.yaw, player.pitch);
            result = `Looking in the same direction as ${player_name}\n`;
            filename = await this.camera.capture();
        } else {
            await bot.lookAt(new Vec3(player.position.x, player.position.y + player.height, player.position.z));
            result = `Looking at player ${player_name}\n`;
            filename = await this.camera.capture();

        }

        return result + `Image analysis: "${await this.analyzeImage(filename)}"`;
    }

    async lookAtPosition(x, y, z) {
        if (!this.allow_vision || !this.agent.prompter.vision_model.sendVisionRequest) {
            return "Vision is disabled. Use other methods to describe the environment.";
        }
        let result = "";
        const bot = this.agent.bot;
        await bot.lookAt(new Vec3(x, y + 2, z));
        result = `Looking at coordinate ${x}, ${y}, ${z}\n`;

        let filename = await this.camera.capture();

        return result + `Image analysis: "${await this.analyzeImage(filename)}"`;
    }

    getCenterBlockInfo() {
        const bot = this.agent.bot;
        const maxDistance = 128; // Maximum distance to check for blocks
        const targetBlock = bot.blockAtCursor(maxDistance);
        
        if (targetBlock) {
            return `Block at center view: ${targetBlock.name} at (${targetBlock.position.x}, ${targetBlock.position.y}, ${targetBlock.position.z})`;
        } else {
            return "No block in center view";
        }
    }

    async analyzeImage(filename) {
        try {
            const imageBuffer = fs.readFileSync(`${this.fp}/${filename}.jpg`);
            const messages = this.agent.history.getHistory();

            const blockInfo = this.getCenterBlockInfo();
            const result = await this.agent.prompter.promptVision(messages, imageBuffer);
            return result + `\n${blockInfo}`;

        } catch (error) {
            console.warn('Error reading image:', error);
            return `Error reading image: ${error.message}`;
        }
    }
} 