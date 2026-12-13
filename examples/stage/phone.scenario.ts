import { defineScenario } from "@phil65/demoreel";

export default defineScenario({
	name: "phone",
	serve: "./phone-app",
	viewport: { width: 780, height: 1688 },
	cssZoom: 2,
	async run(scene, { baseUrl }) {
		await scene.goto(`${baseUrl}/`);
		await scene.caption("It's on your phone right away", { duration: 3500 });
		await scene.page.evaluate("incoming()"); // the app's push notification
		await scene.pause(3000);
		await scene.click("#new", { label: "complete" });
		await scene.pause(1200);
	},
});
