import { spawn } from 'child_process';
import { createWriteStream, mkdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { logoutAgent } from '../mindcraft/mindserver.js';

const init_agent_path = fileURLToPath(new URL('./init_agent.js', import.meta.url));

export class AgentProcess {
    constructor(name, port) {
        this.name = name;
        this.port = port;
    }

    /** What a restart prompts the agent with: what was set for the next one (restart_message), once, or that it was restarted. */
    takeRestartMessage() {
        const message = this.restart_message || 'Agent process restarted.';
        this.restart_message = null;
        return message;
    }

    start(load_memory=false, init_message=null, note=null) {
        this.running = true;

        let args = [init_agent_path, this.name];
        args.push('-n', this.name);
        if (load_memory)
            args.push('-l', load_memory);
        if (init_message)
            args.push('-m', init_message);
        if (note)
            args.push('-q', note);
        args.push('-p', this.port);

        // what the agent prints goes to this console as before, and is added to bots/<name>/output.log, which is
        // never cut short or written over here: each start and each exit gets a line of its own in it
        const agentProcess = spawn(process.execPath, args, { stdio: ['inherit', 'pipe', 'pipe'] });
        let output = null;
        try {
            mkdirSync(`./bots/${this.name}`, { recursive: true });
            output = createWriteStream(`./bots/${this.name}/output.log`, { flags: 'a' });
            output.on('error', () => { output = null; });
            output.write(`\n---- ${new Date().toISOString()} started ----\n`);
        } catch { output = null; }
        agentProcess.stdout.on('data', (data) => { process.stdout.write(data); output?.write(data); });
        agentProcess.stderr.on('data', (data) => { process.stderr.write(data); output?.write(data); });
        
        let last_restart = Date.now();
        agentProcess.on('exit', (code, signal) => {
            console.log(`Agent process exited with code ${code} and signal ${signal}`);
            output?.end(`---- ${new Date().toISOString()} exited with code ${code} and signal ${signal} ----\n`);
            this.running = false;
            logoutAgent(this.name);
            
            if (code !== 0 && signal !== 'SIGINT') {
                // Code 2 is an explicit restart from the controller, not a startup failure.
                if (code !== 2 && Date.now() - last_restart < 10000) {
                    console.error(`Agent process exited too quickly and will not be restarted.`);
                    return;
                }
                console.log('Restarting agent...');
                this.start(true, this.takeRestartMessage());
                last_restart = Date.now();
            }
        });
    
        agentProcess.on('error', (err) => {
            console.error('Agent process error:', err);
        });

        this.process = agentProcess;
    }

    stop() {
        if (!this.running) return;
        this.process.kill('SIGINT');
    }

    /** Stops the process and waits until it is gone, for at most this long. */
    async stopAndWait(ms = 5000) {
        if (!this.running) return;
        await new Promise(resolve => {
            const timer = setTimeout(resolve, ms);
            this.process.once('exit', () => { clearTimeout(timer); resolve(); });
            this.stop();
        });
    }

    forceRestart() {
        if (this.running && this.process && !this.process.killed) {
            console.log(`Agent process for ${this.name} is still running. Attempting to force restart.`);
            
            const restartTimeout = setTimeout(() => {
                console.warn(`Agent ${this.name} did not stop in time. It might be stuck.`);
            }, 5000); // 5 seconds to exit

            this.process.once('exit', () => {
                 clearTimeout(restartTimeout);
                 console.log(`Stopped hanging agent ${this.name}. Now restarting.`);
                 this.start(true, this.takeRestartMessage());
            });
            this.stop(); // sends SIGINT
        } else {
             this.start(true, this.takeRestartMessage());
        }
    }
}
