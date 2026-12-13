import { defineScenario } from "@phil65/demoreel";

// Recorded larger than the 1080p stage, so text stays sharp when the camera moves in.
export default defineScenario({
	name: "laptop",
	serve: "../demo-app",
	viewport: { width: 2560, height: 1440 },
	cssZoom: 2,
	async run(scene, { baseUrl }) {
		await scene.goto(`${baseUrl}/`);
		await scene.caption("Add a task on your laptop", { duration: 3500 });
		await scene.pause(1200);
		await scene.type("#title", "Ship the demo video");
		await scene.type("#owner", "Phil");
		await scene.click("#add", { label: "add task" });
		await scene.highlight("#list li:first-child", { label: "new task", duration: 1400, zoom: true });
	},
});
