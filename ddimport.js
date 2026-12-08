//V14 version
import { GetAnimatedDoors, uploadAnimatedDoorAssets, registerAnimatedDoorSettings, splitUvttLevels } from "./animated_doors.js";
// Persist reusable image identities; individual wall thickness stays on the wall.
Hooks.once("init", registerAnimatedDoorSettings);

Hooks.on("renderSceneDirectory", async (app, html) => {
  let button = document.createElement("button");
  button.innerHTML = "<i class='fas fa-file-import'></i> AD Universal Battlemap Import";
  button.addEventListener("click", ev => {
    new DDImporter().render(true);
  })

  html.querySelector(".directory-footer").insertAdjacentElement("beforeend", button)
})

Hooks.on("init", () => {
  game.settings.register("dd-import-ad-v14", "importSettings", {
    name: "Dungeondraft Default Path",
    scope: "world",
    config: false,
    default: {
      source: "assets",
      bucket: "",
      path: "worlds/" + game.world.id,
      offset: 0.0,
      fidelity: 3,
      multiImageMode: "l",
      webpConversion: true,
      webpQuality: 0.8,
      wallsAroundFiles: true,
      useCustomPixelsPerGrid: false,
      defaultCustomPixelsPerGrid: 100,
      multiLevelUVTT: false,
    }
  })

  game.settings.register("dd-import-ad-v14", "openableWindows", {
    name: "Openable Windows",
    hint: "Should windows be openable? Note that you can make portals import as windows by unchecking 'block light' in Dungeondraft",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  })
})

class DDImportProgress extends foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2) {

  static DEFAULT_OPTIONS = {
    id: "dd-import-ad-v14-progress",
    classes: ["dd-import-ad-v14-progress", "standard-form"],
    window: {
      title: "Importing Map",
      resizable: false,
      controls: []
    },
    position: { width: 420 }
  };

  static PARTS = {
    form: { template: "modules/dd-import-ad-v14/progress.hbs" }
  };

  _backdrop = null;

  async _onRender(options) {
    await super._onRender(options);
    if (!this._backdrop) {
      this._backdrop = document.createElement("div");
      this._backdrop.className = "dd-import-ad-v14-modal-backdrop";
      document.body.appendChild(this._backdrop);
    }
    this.element.style.zIndex = "100";
    const closeBtn = this.element.closest(".application")?.querySelector("[data-action='close']");
    if (closeBtn) closeBtn.style.display = "none";
  }

  async close(options) {
    if (this._backdrop) {
      this._backdrop.remove();
      this._backdrop = null;
    }
    return super.close(options);
  }

  // Pass null/undefined for any argument to leave that field unchanged.
  update(phase, valueOrIndeterminate, max, detail) {
    if (!this.element) return;
    const phaseEl = this.element.querySelector(".dd-progress-phase");
    const detailEl = this.element.querySelector(".dd-progress-detail");
    const bar = this.element.querySelector(".dd-progress-bar");
    if (phase != null && phaseEl) phaseEl.textContent = phase;
    if (detail != null && detailEl) detailEl.textContent = detail;
    if (!bar) return;
    if (valueOrIndeterminate === "indeterminate") {
      bar.removeAttribute("value");
      bar.removeAttribute("max");
    } else if (valueOrIndeterminate != null) {
      bar.value = Number(valueOrIndeterminate);
      bar.max = Number(max ?? 100);
    }
  }
}

class DDImporter extends foundry.applications.api.HandlebarsApplicationMixin(foundry.applications.api.ApplicationV2) {

  static DEFAULT_OPTIONS = {
    id: "dd-import-ad-v14",
    tag: "form",
    classes: ["standard-form"],
    window: {
      title: "AD Universal Battlemap Importer",
      resizable: true
    },
    position: {
      width: 500
    },
    actions: {
      removeLevel: this._onRemoveLevel,
      usePPI: this._onUsePPI,
      addFile: this._onAddFile
    },
    form: {
      submitOnChange: false,
      closeOnSubmit: false,
      handler: this._onSubmit
    }
  }

  /** @override */
  static PARTS = {
    form: {
      template: "modules/dd-import-ad-v14/importer.hbs",
      scrollable: [""]
    },
    footer: {
      template: "templates/generic/form-footer.hbs"
    }
  };


  async _prepareContext() {
    let context = await super._prepareContext();
    let settings = game.settings.get("dd-import-ad-v14", "importSettings")

    context.dataSources = {
      data: "User Data",
      s3: "S3"
    }
    context.defaultSource = settings.source || "data";

    context.s3Bucket = settings.bucket || "";
    try {
      context.bucketOptions = { "": "-" };
      for (let dir of (await FilePicker.browse("s3", "")).dirs) {
        context.bucketOptions[dir] = dir
      }
    }
    catch (e) {
      context.bucketOptions = [];
      console.log("No S3 buckets found")
    }
    context.path = settings.path || "";
    context.offset = settings.offset || 0;
    context.padding = settings.padding || 0.25

    context.multiImageModes = {
      "l": "Levels",
      "g": "Grid",
      "y": "Vertical",
      "x": "Horizontal",
    }
    context.multiImageMode = settings.multiImageMode || "l";
    context.webpConversion = settings.webpConversion;
    context.webpQuality = settings.webpQuality || 0.8;
    context.wallsAroundFiles = settings.wallsAroundFiles;

    context.useCustomPixelsPerGrid = settings.useCustomPixelsPerGrid;
    context.defaultCustomPixelsPerGrid = settings.defaultCustomPixelsPerGrid || 100;

    //psu: Submit stores the retrieved form data in settings and then transfers them her into the context object
    context.multiLevelUVTT = settings.multiLevelUVTT || false
    console.log("UVTT: Output context ", context.multiLevelUVTT)

    context.buttons = [{ type: "submit", label: "Submit", icon: "fa-solid fa-download" }]
    return context
  }


  //Form data retrieval
  static async _onSubmit(event, form, formData) {
    let submitData = formData.object;

    if ((!submitData.bucket) && submitData.source == "s3")
      return ui.notifications.error("Bucket required for S3 upload");

    let fileContents;
    try {
      fileContents = await this._getFileContents();
    } catch (e) {
      console.error("DD-Import error reading files", e);
      ui.notifications.error("Error reading files: " + (e?.message || e));
      return;
    }
    if (fileContents.length === 0) {
      return ui.notifications.error("No valid files to import.");
    }

    let effectiveMode = submitData.mode;
    if (fileContents.length <= 1) effectiveMode = "l";

    //Cepeu: ok most data for foundry upload seems hard coded in settings. No it comes from the form on submitting and is stored in the settings:
    // so either do a settings object for the upload path or add another form element
    game.settings.set("dd-import-ad-v14", "importSettings", {
      source: submitData.source,
      bucket: submitData.bucket,
      path: submitData.path,
      offset: submitData.offset,
      padding: submitData.padding,
      fidelity: submitData.fidelity,
      multiImageMode: submitData.mode,
      webpConversion: submitData.toWebp,
      webpQuality: submitData.webpQuality,
      wallsAroundFiles: submitData.wallsAroundFiles,
      multiLevelUVTT: submitData.multiLevelUVTT,
    });

    const progress = new DDImportProgress();
    await progress.render({ force: true });
    progress.update("Starting import", 0, 100, "");

    //This kicks off the import. It is either a legacy import for "g","y" or "x" or automatically because of the else a _handleImport which is a level type import
    //it also holds the submitData from the form so also submitData.mutliLevelUVTT
    try {
      if (["g", "y", "x"].includes(effectiveMode)) {
        await this._legacyImport(submitData, fileContents, progress);
      }
      else {
        await this._handleImport(submitData, fileContents, progress); //l = level mode if none of the other modes was selected
      }
      progress.update("Done", 100, 100, "");
      setTimeout(() => progress.close(), 800);
      this.close();
    }
    catch (e) {
      console.error("DD-Import error", e);
      ui.notifications.error("Error Importing: " + (e?.message || e));
      progress.close();
      // Importer stays open so the user can adjust settings and retry without re-selecting files.
    }
  }

  async _handleImport(importData, files, progress) {
    //importData holds the submitData from the form so it also holds importData.mutliLevelUVTT = true or false, files holds all files or just one
    //const isMultiLevelFile = this._checkFileContents(files) //this is the check that it is a mulit level UVTT 
    // ==> not necessary with the new splitting of the levels into files regardless if it is a multi level file or not
    //files = files.flatMap(splitUvttLevels);
    //Levels.multi_file = true/false
    // Maybe deconstruct/reconstruct a multi file solution! create files from the stored levels!
    files = files.flatMap(filesContent => splitUvttLevels(filesContent));

    //check for duplicate names
    const usedNames = new Set();

    for (const file of files) {
      let name = file.name;
      let number = 2;

      //check if the name has been stored in the set allready (the set can only hold unuique names/keys)
      while (usedNames.has(name)) {
        //if true then the name is in the set so create a new name with an increasing number
        name = `${file.name}_${number}`;
        number++;
      }

      //store the new (or old name back)
      file.name = name;
      //add the name to the set
      usedNames.add(name);
    }
    //CePeU Animated Doors
    // Animated Doors correction: textures and per-instance orientation must be
    // ready BEFORE _addLevelData creates WallDocuments, not after Scene.create.
    //First step import door assets to be ready once levels are prepared
    const doorPath = game.settings.get("dd-import-ad-v14", "animatedDoorPath")
    await uploadAnimatedDoorAssets(files, {
      path: doorPath || "assets", source: importData.source || "data",
      bucket: importData.bucket
    });

    // Determine the effective scene PPG that fits browser canvas limits for *every* level.
    // Must be computed before _addLevelData so walls/lights/doors share the same scale as the image.
    const requestedPpg = importData.useCustomPixelsPerGrid
      ? importData.customPixelsPerGrid
      : (files[0]?.resolution?.pixels_per_grid || 100);
    let effectivePpg = requestedPpg;
    if (importData.toWebp) { // FIX by Cepeu: Canvas size resolution is only necessary if a webp transform takes place else we want and will have a full resolution import
      let safePpg = requestedPpg;
      for (const f of files) {
        const result = DDImporter._computeEffectivePPG(f.resolution.map_size.x, f.resolution.map_size.y, requestedPpg);
        if (result.ppg < safePpg) safePpg = result.ppg;
      }



      if (safePpg < requestedPpg) {
        if (importData.useCustomPixelsPerGrid) {
          ui.notifications.warn(
            `Custom PPI ${requestedPpg} exceeds the importer canvas limit. ` +
            `The calculated PPI is ${safePpg}. WebP conversion may fail.`
          );
        } else {
          effectivePpg = safePpg;
          ui.notifications.warn(
            `Image downscaled (browser canvas limit): PPI ${requestedPpg} -> ${effectivePpg}`
          );
        }
      }
    }

    let sceneData = this._initializeSceneData(importData, this._getLargestDimensions(files, effectivePpg), effectivePpg);

    const total = files.length;
    for (let i = 0; i < files.length; i++) {
      const content = files[i];
      progress.update(`Level ${i + 1}/${total}: ${content.levelName}`, i, total, "preparing");
      this._addLevelData(sceneData, content, importData);
      progress.update(`Level ${i + 1}/${total}: ${content.levelName}`, i + 0.3, total, "processing image");
      await this._uploadLevelImages(content, sceneData, importData, progress);
      progress.update(`Level ${i + 1}/${total}: ${content.levelName}`, i + 1, total, "done");
    }

    progress.update("Creating scene", "indeterminate", null, "");
    const scene = await Scene.create(sceneData);
    const thumb = await scene.createThumbnail();
    await scene.update({ thumb: thumb.thumb });

  }

  async _uploadLevelImages(content, scene, importData, progress) {
    content.pos_in_image = { x: 0, y: 0 };
    content.pos_in_grid = { x: 0, y: 0 };

    // Skip the canvas roundtrip when no format conversion is needed.
    if (!importData.toWebp) {
      progress?.update(null, "indeterminate", null, "Direct upload " + content.name);
      await DDImporter._uploadFromSourceImage(content, importData);
      return;
    }

    progress?.update(null, "indeterminate", null, "WebP encoding " + content.name);

    const extension = 'webp';
    const effectivePpg = scene.grid.size;
    const width = content.resolution.map_size.x * effectivePpg;
    const height = content.resolution.map_size.y * effectivePpg;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const canvasContext = canvas.getContext("2d");

    const sourceExtension = DDImporter.getImageType(atob(content.image.substr(0, 8)));
    await DDImporter.image2Canvas(canvasContext, content, sourceExtension, width, height);

    await new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        if (!blob) {
          reject(new Error(`Canvas encoding failed despite downscale. Dimensions ${canvas.width}x${canvas.height}.`));
          return;
        }
        blob.arrayBuffer()
          .then(bfr => DDImporter.uploadFile(bfr, content.name, importData.path, importData.source, extension, importData.bucket))
          .then(resolve)
          .catch(reject);
      }, "image/" + extension, importData.webpQuality);
    });
  }

  _initializeSceneData(importData, dimensions, defaultPpg) {

    let gridSize = defaultPpg //Cepeu: Fix for bug below also see _handleImport fix for webp conversion even if full size import was demanded
    //Original code but with bug if webp conversion took place and importData.useCustomPixelsPerGrid is true
    /*
    let gridSize;
    if (importData.useCustomPixelsPerGrid) {
      gridSize = importData.customPixelsPerGrid
      if (defaultPpg < gridSize) {
        ui.notifications.warn(`Image was downscaled (browser canvas limit) for webp compression but now custom PPI override is selected: Custom PPI ${importData.customPixelsPerGrid} -> Webp PPI ${defaultPpg}`);
      }
    } else {
      gridSize = defaultPpg;
    }
*/
    return {
      name: importData.sceneName || importData.levelName0 || "New Scene",
      padding: importData.padding,
      levels: [],
      walls: [],
      lights: [],
      width: dimensions.width,
      height: dimensions.height,
      grid: {
        size: gridSize
      }
    }
  }

  _addLevelData(scene, content, importData) {
    let { fidelity, offset } = importData;

    let id = scene.levels.length == 0 ? "defaultLevel0000" : foundry.utils.randomID();

    let tempScene = new Scene(foundry.utils.deepClone(scene));

    let walls = this.constructor.GetWalls(content, tempScene, 6 - fidelity, offset, scene.grid.size || content.resolution.pixels_per_grid).concat(this.constructor.GetDoors(content, tempScene, offset, scene.grid.size || content.resolution.pixels_per_grid)).map(i => i.toObject());
    let lights = this.constructor.GetLights(content, tempScene, scene.grid.size || content.resolution.pixels_per_grid).map(i => i.toObject())

    walls.forEach(w => {
      w.levels = [id];
    })

    lights.forEach(l => {
      l.levels = [id];
    })

    let level = {
      _id: id,
      name: content.levelName || content.name,
      elevation: { bottom: content.bottom || 0, top: content.top ?? 20 }, //CePeU:Animated Doors mod added elevation information
      background: {
        src: this._createImagePath(content, importData)
      }
    }

    scene.levels.push(level);
    scene.walls = scene.walls.concat(walls);
    scene.lights = scene.lights.concat(lights);
  }



  async _getFileContents() {
    let files = [];
    for (var i = 0; i < this.fileCounter; i++) {
      let input = this.element.querySelector("[name=file" + i + "]")
      let name = this.element.querySelector("[name=levelName" + i + "]")
      let file = input.files[0];

      //PSU add level info
      console.log("FILE LEVEL INFO", file)
      if (file === undefined) { continue }

      try {
        let content = JSON.parse(await file.text());
        content.name = file.name.split(".")[0]; //this adds another name property to the uvtt json for the image BUT it can lead to the same name! For example the same file from two different directory locations
        //CePeU:Animated Doors mod inserted UVTT level_name - If the user enters a level name that one will be taken else the level_name in the UVTT file
        content.levelName = name.value || content.level_name || content.name; //this adds a level name to the parsed json
        files.push(content);
      }
      catch (e) {
        if (this.fileCounter > 1) {
          ui.notifications.warn("Skipping due to error while importing: " + input.files[0].name + " " + e)
        }
        else {
          throw (e)
        }
      }
    }
    return files;
  }

  _getLargestDimensions(files, overridePpg) {
    let largestX = 0;
    let largestY = 0;
    for (let content of files) {
      const ppg = overridePpg ?? content.resolution.pixels_per_grid;
      let x = content.resolution.map_size.x * ppg;
      let y = content.resolution.map_size.y * ppg;

      if (x > largestX) largestX = x;
      if (y > largestY) largestY = y;
    }
    return { width: largestX, height: largestY }
  }

  _checkFileContents(files) {
    //PSU: Check the multi level file if it truly is a multi level file. The information coming from the UVTT property
  }

  _createImagePath(file, importData) {
    let path = importData.path;
    let extension = importData.extension;
    let source = importData.source;
    let endpoint = game.data.files.s3?.endpoint;
    let bucket = importData.bucket;

    extension = this.constructor.getImageType(atob(file.image.substr(0, 8)));

    if (importData.toWebp) {
      extension = "webp";
    }

    if (path && path[path.length - 1] != "/")
      path = path + "/"

    let imagePath = path + file.name + "." + extension;

    if (source === "s3") {
      if (imagePath[0] == "/")
        imagePath = imagePath.slice(1)
      imagePath = endpoint.protocol + '//' + bucket + '.' + endpoint.host + endpoint.path + imagePath;
    }

    return imagePath;
  }


  async _legacyImport({ sceneName, fidelity, offset, padding, source, bucket, path, mode, toWebp, webpQuality, objectWalls, wallsAroundFiles, imageFileName, useCustomPixelsPerGrid, customPixelsPerGrid } = {}, files, progress) {

    let firstFileName;
    var fileName = 'combined'
    for (let f of files) {
      fileName = fileName + '-' + f.name;
      if (firstFileName === undefined) firstFileName = f.name;
    }
    if (files.length == 1) {
      fileName = firstFileName;
    } else if (files.length > 1) {
      ui.notifications.notify("Combining images may take quite some time, be patient")
    }
    if (imageFileName) {
      fileName = imageFileName
      firstFileName = imageFileName
    }
    // lets use the first filename for the scene
    if (sceneName == '') {
      sceneName = firstFileName
    }

    // determine the pixels per grid value to use
    let pixelsPerGrid;
    if (useCustomPixelsPerGrid) {
      pixelsPerGrid = customPixelsPerGrid
    } else {
      pixelsPerGrid = files[0].resolution.pixels_per_grid
    }

    // Pre-flight: total stitched extent in grid units, so we can downscale before
    // allocating a canvas that the browser will silently refuse.
    let totalGridX, totalGridY;
    if (mode === 'x') {
      totalGridX = files.length * files[0].resolution.map_size.x;
      totalGridY = files[0].resolution.map_size.y;
    } else if (mode === 'y') {
      totalGridX = files[0].resolution.map_size.x;
      totalGridY = files.length * files[0].resolution.map_size.y;
    } else if (mode === 'g') {
      const hwidth = Math.ceil(Math.sqrt(files.length));
      totalGridX = hwidth * files[0].resolution.map_size.x;
      totalGridY = Math.ceil(files.length / hwidth) * files[0].resolution.map_size.y;
    } else {
      totalGridX = files[0].resolution.map_size.x;
      totalGridY = files[0].resolution.map_size.y;
    }

    const limitCheck = DDImporter._computeEffectivePPG(totalGridX, totalGridY, pixelsPerGrid);
    if (limitCheck.scaled) {
      ui.notifications.warn(`Image downscaled (browser canvas limit): PPI ${limitCheck.originalPpg} -> ${limitCheck.ppg}`);
      pixelsPerGrid = limitCheck.ppg;
    }
    console.log("Grid PPI =", pixelsPerGrid);

    // do the placement math
    let size = {}
    size.x = files[0].resolution.map_size.x
    size.y = files[0].resolution.map_size.y
    let grid_size = { 'x': size.x, 'y': size.y }
    size.x = size.x * pixelsPerGrid
    size.y = size.y * pixelsPerGrid

    let count = files.length
    var width, height, gridw, gridh
    // respect the stitching mode
    if (mode == 'y') {
      // vertical stitching
      gridw = grid_size.x
      gridh = count * grid_size.y
      for (var f = 0; f < files.length; f++) {
        files[f].pos_in_image = { "x": 0, "y": f * size.y }
        files[f].pos_in_grid = { "x": 0, "y": f * grid_size.y }
      }
    } else if (mode == 'x') {
      // horizontal stitching
      for (var f = 0; f < files.length; f++) {
        files[f].pos_in_image = { "y": 0, "x": f * size.x }
        files[f].pos_in_grid = { "y": 0, "x": f * grid_size.x }
      }
      gridw = count * grid_size.x
      gridh = grid_size.y
    } else if (mode == 'g') {
      // grid is the most complicated one
      // we count the rows, as we fill them up first, e.g. 5 images will end up in 2 rows, the first with 3 the second with two images.
      var vcount = 0
      var hcount = count
      var index = 0
      let hwidth = Math.ceil(Math.sqrt(count))
      // continue as there are images left
      while (hcount > 0) {
        var next_v_index = index + hwidth
        // fill up each row, until all images are placed
        while (index < Math.min(next_v_index, files.length)) {
          files[index].pos_in_image = { "y": vcount * size.y, "x": (index - vcount * hwidth) * size.x }
          files[index].pos_in_grid = { "y": vcount * grid_size.y, "x": (index - vcount * hwidth) * grid_size.x }
          index += 1
        }
        hcount -= hwidth
        vcount += 1
      }
      gridw = hwidth * grid_size.x
      gridh = vcount * grid_size.y
    }
    width = gridw * pixelsPerGrid
    height = gridh * pixelsPerGrid
    //placement math done.
    //Now use the image direct, in case of only one image and no conversion required
    var image_type = '?'

    // This code works for both single files and multiple files and supports resizing during scene generation
    // Use a canvas to place the image in case we need to convert something
    let thecanvas = document.createElement('canvas');
    thecanvas.width = width;
    thecanvas.height = height;
    let mycanvas = thecanvas.getContext("2d");
    for (var fidx = 0; fidx < files.length; fidx++) {
      progress.update(`Tile ${fidx + 1}/${files.length}`, fidx, files.length, "drawing to canvas")
      let f = files[fidx];
      image_type = DDImporter.getImageType(atob(f.image.substr(0, 8)));
      await DDImporter.image2Canvas(mycanvas, f, image_type, size.x, size.y)
    }
    if (toWebp) {
      image_type = 'webp';
    }
    progress.update("Upload", "indeterminate", null, fileName + "." + image_type);

    var p = new Promise(function (resolve, reject) {
      thecanvas.toBlob(function (blob) {
        if (!blob) {
          reject(new Error(`Canvas encoding failed. Dimensions ${thecanvas.width}x${thecanvas.height}.`));
          return;
        }
        blob.arrayBuffer()
          .then(bfr => DDImporter.uploadFile(bfr, fileName, path, source, image_type, bucket))
          .then(resolve)
          .catch(reject);
      }, "image/" + image_type, (toWebp ? webpQuality : undefined))
    })



    // aggregate the walls and place them right
    let aggregated = {
      "format": 0.2,
      "resolution": {
        "map_origin": { "x": files[0].resolution.map_origin.x, "y": files[0].resolution.map_origin.y },
        "map_size": { "x": gridw, "y": gridh },
        "pixels_per_grid": pixelsPerGrid,
      },
      "line_of_sight": [],
      "portals": [],
      "environment": files[0]["environment"],
      "lights": [],
    }
    // CePeU Animated Doors
    // Keep the extension when the legacy importer combines maps. It previously
    // discarded animated object instances and left dangling portal links.


    // adapt the walls
    for (var fidx = 0; fidx < files.length; fidx++) {
      let f = files[fidx];
      const delta = {
        x: f.pos_in_grid.x + aggregated.resolution.map_origin.x - f.resolution.map_origin.x,
        y: f.pos_in_grid.y + aggregated.resolution.map_origin.y - f.resolution.map_origin.y
      };
      if (objectWalls)
        f.line_of_sight = f.line_of_sight.concat(f.objects_line_of_sight || [])
      f.line_of_sight.forEach(function (los) {
        los.forEach(function (z) {
          z.x += delta.x
          z.y += delta.y
        })
      })
      f.portals.forEach(function (port) {
        if (port.animated) port.animated_door_id = `${fidx}:${port.animated_door_id}`;
        port.position.x += delta.x
        port.position.y += delta.y
        port.bounds.forEach(function (z) {
          z.x += delta.x
          z.y += delta.y
        })
      })
      f.lights.forEach(function (port) {
        port.position.x += delta.x
        port.position.y += delta.y
      })

      aggregated.line_of_sight = aggregated.line_of_sight.concat(f.line_of_sight)
      //Add wall around the image
      if (wallsAroundFiles && files.length > 1) {
        aggregated.line_of_sight.push(
          [
            { 'x': f.pos_in_grid.x, 'y': f.pos_in_grid.y },
            { 'x': f.pos_in_grid.x + f.resolution.map_size.x, 'y': f.pos_in_grid.y },
            { 'x': f.pos_in_grid.x + f.resolution.map_size.x, 'y': f.pos_in_grid.y + f.resolution.map_size.y },
            { 'x': f.pos_in_grid.x, 'y': f.pos_in_grid.y + f.resolution.map_size.y },
            { 'x': f.pos_in_grid.x, 'y': f.pos_in_grid.y }
          ])
      }
      aggregated.lights = aggregated.lights.concat(f.lights)
      aggregated.portals = aggregated.portals.concat(f.portals)
    }
    await p
    progress.update("Creating scene", "indeterminate", null, sceneName);
    await DDImporter.DDImport(aggregated, sceneName, fileName, path, fidelity, offset, padding, image_type, bucket, game.data.files.s3?.endpoint, source, pixelsPerGrid)
  }


  static _onRemoveLevel(ev, target) {
    target.parentElement.remove();
    this.fileCounter--;
    this._checkMultiMode()
  }

  static _onUsePPI(ev, target) {
    if (this.element.querySelector('[name="useCustomPixelsPerGrid"]').checked) {
      this.element.querySelector(".custom-gridPPI-section").style.display = ""
    } else {
      this.element.querySelector(".custom-gridPPI-section").style.display = "none"
    }
  }

  static _onAddFile(ev, target) {
    let div = document.createElement("div");
    div.classList.add("level");

    div.innerHTML = `
      <input type="text" name="levelName${this.fileCounter}" class="level-name" placeholder="Level Name">
      <input class="file-input" type='file' name='file${this.fileCounter}' accept=".dd2vtt,.df2vtt,.uvtt" />
      <a data-action="removeLevel"><i class="fa-solid fa-xmark"></i></a>
    `

    this.fileCounter++;
    let button = this.element.querySelector(".add-file");
    button.insertAdjacentElement("beforebegin", div)
    this._checkMultiMode()
  }

  async _onRender(options) {
    await super._onRender(options)

    this.checkPath()
    this.checkFidelity()
    this.checkSource()
    this.checkWebp()
    this.checkMultiLevelImport()

    this.element.querySelector("[name='path']").addEventListener("keyup", ev => this.checkPath())
    this.element.querySelector(".fidelity-input").addEventListener("change", ev => this.checkFidelity())
    this.element.querySelector(".source-selector").addEventListener("change", ev => this.checkSource())
    this.element.querySelector(".convert-to-webp").addEventListener("change", ev => this.checkWebp())
    this.element.querySelector("[name='mode']").addEventListener("change", ev => this._checkMultiMode())
    this.element.querySelector(".multiLevelImport").addEventListener("change", ev => this.checkMultiLevelImport())



    this.fileCounter = 1;
  }

  checkMultiLevelImport() {
    console.log("Multi Level Import was clicked")
    if (this.element.querySelector("[name='multiLevelUVTT']").checked) {
      this.element.querySelector(".add-file").style.display = "none"
    }
    else {
      this.element.querySelector(".add-file").style.display = ""
    }
  }

  _checkMultiMode() {
    if (this.fileCounter > 1) {
      this.element.querySelector(".multi-mode-section").style.display = "";
      let multiMode = this.element.querySelector("[name=mode]");
      let wallsAroundFiles = this.element.querySelector("[name=wallsAroundFiles]").parentElement;
      let imageFileName = this.element.querySelector("[name=imageFileName]").parentElement;
      if (multiMode.value == "l") {
        wallsAroundFiles.style.display = "none";
        imageFileName.style.display = "none";
        this.element.querySelector(".levels .info").style.display = ""

      }
      else {
        wallsAroundFiles.style.display = "";
        imageFileName.style.display = "";
        this.element.querySelector(".levels .info").style.display = "none"
      }
    }
    else {
      this.element.querySelector(".multi-mode-section").style.display = "none"
    }
  }

  checkPath() {
    let pathValue = this.element.querySelector("[name='path']").value
    if (pathValue[1] == ":") {
      this.element.querySelector(".warning.path").style.display = ""
    }
    else
      this.element.querySelector(".warning.path").style.display = "none"
  }

  checkFidelity() {
    let fidelityValue = this.element.querySelector("[name='fidelity']").value
    if (Number(fidelityValue) > 1) {
      this.element.querySelector(".warning.fidelity").style.display = ""
    }
    else
      this.element.querySelector(".warning.fidelity").style.display = "none"

  }

  checkWebp() {
    if (this.element.querySelector("[name='toWebp']").checked) {
      this.element.querySelector(".conversion-quality").style.display = ""
    }
    else {
      this.element.querySelector(".conversion-quality").style.display = "none"
    }
  }

  checkSource() {
    let sourceValue = this.element.querySelector("[name='source']").value;
    if (sourceValue == "s3") {
      this.element.querySelector(".s3-section").style.display = ""
    }
    else {
      this.element.querySelector(".s3-section").style.display = "none"
    }

  }


  static DecodeImage(file) {
    var byteString = atob(file.image);
    var ab = new ArrayBuffer(byteString.length);
    var ia = new Uint8Array(ab);

    for (var i = 0; i < byteString.length; i++) {
      ia[i] = byteString.charCodeAt(i);
    }
    return ab;
  }

  static Uint8ToBase64(u8Arr) {
    var CHUNK_SIZE = 0x8000;
    var index = 0;
    var length = u8Arr.length;
    var result = '';
    var slice;
    // we need to do slices for large amount of data
    while (index < length) {
      slice = u8Arr.subarray(index, Math.min(index + CHUNK_SIZE, length));
      result += String.fromCharCode.apply(null, slice);
      index += CHUNK_SIZE;
    }
    return btoa(result);
  }


  static Uint8ToBlob(u8Arr, type) {
    return new Blob([u8Arr], { type: "image/" + type });
  }

  static getImageType(bytes) {
    let magic = bytes.substr(0, 4);
    if (magic == "\u0089PNG") {
      return 'png'
    } else if (magic == "RIFF") {
      return 'webp';
    } else if (magic == "\u00ff\u00d8\u00ff\u00e0") {
      return 'jpeg';
    }
    return 'png';
  }

  //CEPEU: Upload path
  //should be usable for door assets
  //Maybe upload and deposit multi level file pictures here! Output content and importData here to check
  static async _uploadFromSourceImage(content, importData) {
    const buffer = DDImporter.DecodeImage(content);
    const extension = DDImporter.getImageType(atob(content.image.substr(0, 8)));
    await DDImporter.uploadFile(buffer, content.name, importData.path, importData.source, extension, importData.bucket);
    return extension;
  }

  static image2Canvas(canvas, file, extension, imageWidth, imageHeight) {
    return new Promise(function (resolve) {
      var image = new Image();
      image.decoding = 'sync';
      image.addEventListener('load', function () {
        image.decode().then(() => {
          canvas.drawImage(image, file.pos_in_image.x, file.pos_in_image.y, imageWidth, imageHeight);
          resolve()
        }).catch(e => {
          console.log("decode failed because of DOMException, lets try directly");
          console.log(e);
          canvas.drawImage(image, file.pos_in_image.x, file.pos_in_image.y, imageWidth, imageHeight);
          resolve()
        });
      });
      image.src = URL.createObjectURL(DDImporter.Uint8ToBlob(DDImporter.DecodeImage(file), extension))
    });
  }


  //CEPEU: Upload file, needs a change because of changes in the api
  static async uploadFile(file, name, path, source, extension, bucket) {
    let uploadFile = new File([file], name + "." + extension, { type: 'image/' + extension });
    await foundry.applications.apps.FilePicker.implementation.upload(source, path, uploadFile, { bucket: bucket })
  }

  //Import DD data
  static async DDImport(file, sceneName, fileName, path, fidelity, offset, padding, extension, bucket, endpoint, source, pixelsPerGrid) {
    // CePeU Animated Doors
    // Same ordering fix for the legacy import path. The merged file is the
    // object passed to GetAnimatedDoors, so prepare that exact object here.
    await uploadAnimatedDoorAssets([file], { path: path || "assets", source: source || "data", bucket });

    if (path && path[path.length - 1] != "/")
      path = path + "/"
    let imagePath = path + fileName + "." + extension;
    if (source === "s3") {
      if (imagePath[0] == "/")
        imagePath = imagePath.slice(1)
      imagePath = endpoint.protocol + '//' + bucket + '.' + endpoint.host + endpoint.path + imagePath;
    }
    let newScene = new Scene({
      name: sceneName,
      grid: { size: pixelsPerGrid },
      levels: [
        {
          name: "Level",
          background: {
            src: imagePath
          },
        }
      ],
      width: pixelsPerGrid * file.resolution.map_size.x,
      height: pixelsPerGrid * file.resolution.map_size.y,
      padding: padding,
      shiftX: 0,
      shiftY: 0
    })
    newScene.updateSource(
      {
        walls: this.GetWalls(file, newScene, 6 - fidelity, offset, pixelsPerGrid).concat(this.GetDoors(file, newScene, offset, pixelsPerGrid)).map(i => i.toObject()), // door assets
        lights: this.GetLights(file, newScene, pixelsPerGrid).map(i => i.toObject())
      })
    //mergeObject(newScene.data, {walls: walls.concat(doors), lights: lights})
    let scene = await Scene.create(newScene.toObject());
    scene.createThumbnail().then(thumb => {
      scene.update({ "thumb": thumb.thumb });
    })
  }

  static GetWalls(file, scene, skipNum, offset, pixelsPerGrid) {
    let walls = [];
    let ddWalls = file.line_of_sight

    for (let wsIndex = 0; wsIndex < ddWalls.length; wsIndex++) {
      let wallSet = ddWalls[wsIndex]
      // Find walls that directly end on this walls endpoints. So we can close walls, after applying offets
      let connectTo = []
      let connectedTo = []
      for (let i = 0; i < ddWalls.length; i++) {

        if (i == wsIndex) continue
        if (wallSet[wallSet.length - 1].x == ddWalls[i][0].x && wallSet[wallSet.length - 1].y == ddWalls[i][0].y) {
          connectTo.push(ddWalls[i][0])
        }
        if (wallSet[0].x == ddWalls[i][ddWalls[i].length - 1].x && wallSet[0].y == ddWalls[i][ddWalls[i].length - 1].y) {
          connectedTo.push(wallSet[0])
        }
      }

      if (offset != 0) {
        wallSet = this.makeOffsetWalls(wallSet, offset)
      }
      wallSet = this.preprocessWalls(wallSet, skipNum)
      // Connect to walls that end *before* the current wall
      for (let i = 0; i < connectedTo.length; i++) {
        if (DDImporter.isWithinMap(file, connectedTo[i]) || DDImporter.isWithinMap(file, wallSet[0]))
          walls.push(this.makeWall(file, scene, connectedTo[i], wallSet[0], pixelsPerGrid))
      }
      for (let i = 0; i < wallSet.length - 1; i++) {
        if (DDImporter.isWithinMap(file, wallSet[i]) || DDImporter.isWithinMap(file, wallSet[i + 1]))
          walls.push(this.makeWall(file, scene, wallSet[i], wallSet[i + 1], pixelsPerGrid))
      }
      // Connect to walls that end *after* the current wall
      for (let i = 0; i < connectTo.length; i++) {
        if (DDImporter.isWithinMap(file, wallSet[wallSet.length - 1]) || DDImporter.isWithinMap(file, connectTo[i]))
          walls.push(this.makeWall(file, scene, wallSet[wallSet.length - 1], connectTo[i], pixelsPerGrid))
      }
    }

    return walls.filter(w => w)
  }

  static makeWall(file, scene, pointA, pointB, pixelsPerGrid) {
    let sceneDimensions = scene.getDimensions()
    let offsetX = sceneDimensions.sceneX
    let offsetY = sceneDimensions.sceneY
    let originX = file.resolution.map_origin.x
    let originY = file.resolution.map_origin.y

    try {
      return new WallDocument({
        c: [
          ((pointA.x - originX) * pixelsPerGrid) + offsetX,
          ((pointA.y - originY) * pixelsPerGrid) + offsetY,
          ((pointB.x - originX) * pixelsPerGrid) + offsetX,
          ((pointB.y - originY) * pixelsPerGrid) + offsetY
        ]
      })
    }
    catch (e) {
      console.error("Could not create Wall Document: " + e)
    }
  }

  static preprocessWalls(wallSet, numToSkip) {
    let toRemove = [];
    let skipCounter = 0;
    for (let i = 0; i < wallSet.length - 2; i++) {
      if (i != 0 && i != wallSet.length - 2 && this.distance(wallSet[i], wallSet[i + 1]) < 0.3) {
        if (skipCounter == numToSkip) {
          skipCounter = 0;
        }
        else {
          skipCounter++;
          toRemove.push(i);
        }
      }
      else
        skipCounter = 0;
    }
    if (toRemove.length) {
      for (let i = toRemove.length - 1; i > 0; i--) {
        wallSet.splice(toRemove[i], 1)
      }
    }
    return wallSet
  }

  static makeOffsetWalls(wallSet, offset, shortWallThreshold = 0.3, shortWallAmountThreshold = 70) {
    let wallinfo = [];
    let shortWalls = this.GetShortWallCount(wallSet, shortWallThreshold);
    // Assume short wallsets or containing long walls are not caves.
    let shortWallAmount = Math.round((shortWalls / wallSet.length) * 100);
    if (wallSet.length < 10 || shortWallAmount < shortWallAmountThreshold) {
      return wallSet
    }
    // connect the ends if they match
    if (wallSet[0].x == wallSet[wallSet.length - 1].x && wallSet[0].y == wallSet[wallSet.length - 1].y) {
      wallSet.push(wallSet[1]);
      wallSet.push(wallSet[2]);
    }
    for (let i = 0; i < wallSet.length - 1; i++) {
      let slope;
      let myoffset;
      let woffset;
      let m;
      if ((wallSet[i + 1].x - wallSet[i].x) == 0) {
        slope = undefined;
        myoffset = offset;
        if (wallSet[i + 1].y < wallSet[i].y) {
          myoffset = -myoffset;
        }
        woffset = { x: myoffset, y: 0 }
        m = 0;
      } else {
        slope = ((wallSet[i + 1].y - wallSet[i].y) / (wallSet[i + 1].x - wallSet[i].x))
        let dir = (wallSet[i + 1].x - wallSet[i].x) >= 0;
        woffset = this.GetOffset(slope, offset, dir);
        m = wallSet[i].x + woffset.x - wallSet[i].y + woffset.y
      }
      let x = wallSet[i].x + woffset.x
      let y = wallSet[i].y + woffset.y
      wallinfo.push({
        x: x,
        y: y,
        slope: slope,
        m: m
      })
    }
    let newWallSet = []
    for (let i = 0; i < wallSet.length - 2; i++) {
      newWallSet.push(this.interception(wallinfo[i], wallinfo[i + 1]));
    }
    return newWallSet
  }

  static GetShortWallCount(wallSet, shortWallThreshold) {
    let shortCount = 0;
    for (let i = 0; i < wallSet.length - 1; i++) {
      if (this.distance(wallSet[i], wallSet[i + 1]) < shortWallThreshold) {
        shortCount++;
      }
    }
    return shortCount
  }

  static GetOffset(slope, offset, dir) {
    let yoffset = Math.sqrt((offset * offset) / (1 + slope * slope));
    let xoffset = slope * yoffset;
    if ((slope <= 0 && dir) || (slope > 0 && dir)) {
      return { x: xoffset, y: -yoffset }
    }
    return { x: -xoffset, y: yoffset }
  }

  static interception(wallinfo1, wallinfo2) {
    /*
     * x = (m2-m1)/(k1-k2)
     * y = k1*x + m1
     */
    if (wallinfo1.slope == undefined && wallinfo2.slope == undefined) {
      return { x: wallinfo1.x, y: (wallinfo1.y + wallinfo2.y) / 2 }
    }
    else if (wallinfo1.slope == undefined) {
      let m2 = wallinfo2.y - wallinfo2.slope * wallinfo2.x
      return { x: wallinfo1.x, y: wallinfo2.slope * wallinfo1.x + m2 }
    }
    else if (wallinfo2.slope == undefined) {
      let m1 = wallinfo1.y - wallinfo1.slope * wallinfo1.x
      return { x: wallinfo2.x, y: wallinfo1.slope * wallinfo2.x + m1 }
    }
    /* special case if we skipped a short wall, which leads to two parallel walls,
     * or we have a straight wall with multiple points. */
    else if (wallinfo1.slope == wallinfo2.slope) {
      if (wallinfo1.slope == 0) {
        return { x: wallinfo1.x + (wallinfo2.x - wallinfo1.x) / 2, y: wallinfo1.y }
      } else {
        return { x: wallinfo1.x, y: wallinfo1.y + (wallinfo2.y - wallinfo1.y) / 2 }
      }

    }
    let m1 = wallinfo1.y - wallinfo1.slope * wallinfo1.x
    let m2 = wallinfo2.y - wallinfo2.slope * wallinfo2.x
    let x = (m2 - m1) / (wallinfo1.slope - wallinfo2.slope)
    return { x: x, y: wallinfo1.slope * x + m1 }
  }

  static distance(p1, p2) {
    return Math.sqrt(Math.pow((p1.x - p2.x), 2) + Math.pow((p1.y - p2.y), 2))
  }

  static GetDoors(file, scene, offset, pixelsPerGrid) {
    // CePeU Animated Doors
    // Dispatch before the old portal loop: its cave-wall offset helper expects
    // point arrays and cannot safely process animated portal records.
    if (file.animated_doors) return GetAnimatedDoors(file, scene, offset, pixelsPerGrid);
    // if no animated doors are found the following code will be the fallback. Else an array of doors is returned
    let doors = [];
    let ddDoors = file.portals;
    let sceneDimensions = scene.getDimensions()
    let offsetX = sceneDimensions.sceneX
    let offsetY = sceneDimensions.sceneY
    let originX = file.resolution.map_origin.x
    let originY = file.resolution.map_origin.y

    if (offset != 0) {
      ddDoors = this.makeOffsetWalls(ddDoors, offset)
    }
    console.log("doors array iterate", ddDoors)
    for (let door of ddDoors) {
      try {

        doors.push(new WallDocument({
          c: [
            ((door.bounds[0].x - originX) * pixelsPerGrid) + offsetX,
            ((door.bounds[0].y - originY) * pixelsPerGrid) + offsetY,
            ((door.bounds[1].x - originX) * pixelsPerGrid) + offsetX,
            ((door.bounds[1].y - originY) * pixelsPerGrid) + offsetY
          ],
          door: game.settings.get("dd-import-ad-v14", "openableWindows") ? 1 : (door.closed ? 1 : 0), // If openable windows - all portals should be doors, otherwise, only portals that "block light" should be openable (doors)
          light: door.closed ? CONST.WALL_SENSE_TYPES.NORMAL : CONST.WALL_SENSE_TYPES.PROXIMITY,
          sight: door.closed ? CONST.WALL_SENSE_TYPES.NORMAL : CONST.WALL_SENSE_TYPES.PROXIMITY,
          threshold: door.closed ? {} : { attenuation: true, light: 10, sight: 10 }
        }))
      }
      catch (e) {
        console.error("Could not create Wall Document (door): " + e)
      }
    }

    //check if this needs to be called earlier and the replacement needs to take place. What if there is no regular door instance? Meaning if there is no regular portal at all?
    //Then we want to return object doors anyway
    return doors.filter(d => d)
  }

  static GetLights(file, scene, pixelsPerGrid) {
    let lights = [];
    let sceneDimensions = scene.getDimensions()
    let offsetX = sceneDimensions.sceneX
    let offsetY = sceneDimensions.sceneY
    for (let light of file.lights) {
      if (DDImporter.isWithinMap(file, light.position)) {
        try {
          let newLight = new AmbientLightDocument({
            x: ((light.position.x - file.resolution.map_origin.x) * pixelsPerGrid) + offsetX,
            y: ((light.position.y - file.resolution.map_origin.y) * pixelsPerGrid) + offsetY,
            rotation: 0,

            config: {
              angle: 360,
              color: "#" + light.color.substring(2),
              dim: light.range * (game.system.grid.distance || 1),
              bright: (light.range * (game.system.grid.distance || 1)) / 2,
              alpha: (0.05 * light.intensity)
            }
          })
          lights.push(newLight);
        }
        catch (e) {
          console.error("Could not create AmbientLight Document: " + e)
        }
      }
    }
    return lights.filter(l => l);
  }

  /**
   * Checks if point is within map crop
   * 
   * @param {Object} file uvtt file
   * @param {Object} position {x, y}
   * @returns 
   */
  static isWithinMap(file, position) {

    let map_originX = file.resolution.map_origin.x
    let map_originY = file.resolution.map_origin.y

    let map_sizeX = file.resolution.map_size.x
    let map_sizeY = file.resolution.map_size.y


    let within;

    if (
      position.x >= map_originX &&
      position.x <= map_originX + map_sizeX &&
      position.y >= map_originY &&
      position.y <= map_originY + map_sizeY)
      within = true
    else within = false

    return within

  }

  // Conservative cross-browser canvas ceiling. Safari historically caps near 16k linear / ~256MB
  // total bitmap memory; 11000 x 11000 RGBA ~= 484MB raw but in practice fits because of internal
  // tiling. Tested against Chrome/Firefox/Safari with WebP encoding without OOM.
  static BROWSER_LIMITS = {
    maxDim: 11000,
    maxArea: 11000 * 11000
  };

  static _computeEffectivePPG(mapSizeX, mapSizeY, requestedPpg) {
    const maxSide = Math.max(mapSizeX, mapSizeY);
    const otherSide = Math.min(mapSizeX, mapSizeY);
    let ppg = requestedPpg;
    let scaled = false;

    if (maxSide * ppg > DDImporter.BROWSER_LIMITS.maxDim) {
      ppg = Math.floor(DDImporter.BROWSER_LIMITS.maxDim / maxSide);
      scaled = true;
    }
    if ((maxSide * ppg) * (otherSide * ppg) > DDImporter.BROWSER_LIMITS.maxArea) {
      const areaPpg = Math.floor(Math.sqrt(DDImporter.BROWSER_LIMITS.maxArea / (maxSide * otherSide)));
      if (areaPpg < ppg) {
        ppg = areaPpg;
        scaled = true;
      }
    }

    if (ppg < 10) {
      throw new Error(`Map is too large to import in this browser: even at PPI ${ppg}, the canvas would exceed limits. Grid extent: ${mapSizeX} x ${mapSizeY}.`);
    }
    return { ppg, scaled, originalPpg: requestedPpg };
  }

}
