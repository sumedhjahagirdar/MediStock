
const { Builder, By, until } = require("selenium-webdriver");

async function runTests() {
    const driver = await new Builder()
        .forBrowser("chrome")
        .build();

    let passed = 0;
    let failed = 0;

    const medicineName = "SeleniumTest" + Date.now();

    async function test(name, callback) {
        try {
            await callback();
            console.log("PASS:", name);
            passed++;
        } catch (error) {
            console.log("FAIL:", name, "-", error.message);
            failed++;
        }
    }

    try {
        await driver.manage().window().maximize();
        await driver.get("http://localhost:3000");

        // TEST CASE 1: Homepage loading
        await test("Homepage loads successfully", async () => {
            await driver.wait(
                until.elementLocated(By.tagName("body")),
                5000
            );

            const title = await driver.getTitle();

            if (!title.toLowerCase().includes("medistock")) {
                throw new Error("Incorrect page title");
            }
        });

        // TEST CASE 2: Inventory display
        await test("Medicine inventory is displayed", async () => {
            const table = await driver.findElement(
                By.tagName("table")
            );

            if (!await table.isDisplayed()) {
                throw new Error("Inventory table is hidden");
            }
        });

        // TEST CASE 3: Add medicine
        await test("Add a new medicine", async () => {

            const name = await driver.findElement(By.id("name"));

            // Open form only if it is hidden
            if (!await name.isDisplayed()) {
                const addButton = await driver.findElement(
                    By.xpath("//button[contains(., 'Add Medicine')]")
                );

                await addButton.click();
                await driver.wait(
                    until.elementIsVisible(name),
                    5000
                );
            }

            await name.clear();
            await name.sendKeys(medicineName);

            await driver.findElement(By.id("category"))
                .sendKeys("Tablet");

            await driver.findElement(By.id("price"))
                .sendKeys("40");

            await driver.findElement(By.id("quantity"))
                .sendKeys("25");

            await driver.findElement(By.id("expiryDate"))
                .sendKeys("12312028");

            const saveButton = await driver.findElement(
    By.xpath("//button[contains(., 'Save Medicine')]")
);

await saveButton.click();

            await driver.wait(
                until.elementLocated(
                    By.xpath(
                        `//tr[.//td[contains(., '${medicineName}')]]`
                    )
                ),
                5000
            );
        });

        // TEST CASE 4: Search medicine
        await test("Search medicine", async () => {
            const search = await driver.findElement(
                By.id("search")
            );

            await search.clear();
            await search.sendKeys(medicineName);

            const result = await driver.wait(
                until.elementLocated(
                    By.xpath(
                        `//tr[.//td[contains(., '${medicineName}')]]`
                    )
                ),
                5000
            );

            if (!await result.isDisplayed()) {
                throw new Error("Search result not visible");
            }
        });

        // TEST CASE 5: Delete medicine
        await test("Delete medicine", async () => {

            const search = await driver.findElement(
                By.id("search")
            );

            await search.clear();

            const row = await driver.wait(
                until.elementLocated(
                    By.xpath(
                        `//tr[.//td[contains(., '${medicineName}')]]`
                    )
                ),
                5000
            );

            const deleteButton = await row.findElement(
                By.tagName("button")
            );

            await deleteButton.click();

            await driver.wait(
                until.alertIsPresent(),
                3000
            );

            await driver.switchTo().alert().accept();

            await driver.wait(async () => {
                const elements = await driver.findElements(
                    By.xpath(
                        `//tr[.//td[contains(., '${medicineName}')]]`
                    )
                );

                return elements.length === 0;
            }, 5000);
        });

    } finally {
        console.log("\n========== TEST SUMMARY ==========");
        console.log("Passed:", passed);
        console.log("Failed:", failed);
        console.log("Total:", passed + failed);

        await driver.quit();
    }
}

runTests();
