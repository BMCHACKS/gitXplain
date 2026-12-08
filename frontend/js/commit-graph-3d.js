import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DRenderer, CSS2DObject } from "three/addons/renderers/CSS2DRenderer.js";
import { assignLanes, colorForLane } from "./commit-layout.js";
import { createAuthorAvatar } from "./avatar.js";

const LANE_GAP = 4.5;
const ROW_GAP = 2.8;
const DEPTH_GAP = 4.5;
const NODE_RADIUS = 0.7;
const MERGE_RADIUS = 0.95;
const HEAD_RADIUS = 0.85;
const TUBE_RADIUS = 0.12;
const PLAYBACK_INTERVAL_MS = 650;

/**
 * Interactive 3D commit-history explorer.
 * Consumes the same commit/parent/branch payloads as the 2D graph.
 */
export class CommitGraph3D {
  constructor(container, { onSelectCommit, onLoadMore, onClearSelection } = {}) {
    this.container = container;
    this.onSelectCommit = onSelectCommit;
    this.onLoadMore = onLoadMore;
    this.onClearSelection = onClearSelection;

    this.commits = [];
    this.branches = [];
    this.total = 0;
    this.loading = false;
    this.query = "";
    this.selectedHash = null;
    this.active = false;
    this.pointer = new THREE.Vector2();
    this.raycaster = new THREE.Raycaster();
    this.nodeMeshes = new Map();
    this.childrenByParent = new Map();
    this.laneByHash = new Map();
    this.worldByHash = new Map();
    this.branchLaneMap = new Map();
    this.tubeMeshes = [];
    this.labelObjects = [];
    this.frame = 0;
    this.dragMoved = false;
    this.pointerDown = null;
    this.lastClickAt = 0;
    this.lastClickHash = null;
    this._hasFittedOnce = false;
    this.hoverHash = null;
    this.clock = new THREE.Clock();
    this.cameraTween = null;
    this.pulsePhase = 0;
    this.relatedSet = new Set();
    this.hoverRelatedSet = new Set();
    this.isolatedBranch = null;
    this.playback = {
      playing: false,
      index: 0,
      order: [],
      timer: null,
      revealCount: Infinity,
    };

    this.sharedSphere = new THREE.SphereGeometry(1, 24, 18);
    this.sharedMerge = new THREE.IcosahedronGeometry(1, 0);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color("#f7f4f2");

    this.camera = new THREE.PerspectiveCamera(48, 1, 0.1, 4000);
    this.camera.position.set(22, 14, 34);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.domElement.className = "commit-graph-3d__canvas";
    this.renderer.domElement.setAttribute("tabindex", "0");
    this.renderer.domElement.setAttribute("aria-label", "3D commit history explorer");
    this.container.append(this.renderer.domElement);

    this.labelRenderer = new CSS2DRenderer();
    this.labelRenderer.domElement.className = "commit-graph-3d__labels";
    this.container.append(this.labelRenderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 4;
    this.controls.maxDistance = 400;
    this.controls.screenSpacePanning = true;
    this.controls.target.set(0, 0, 0);
    this.controls.addEventListener("start", () => this.pausePlayback({ keepReveal: true }));

    this.scene.add(new THREE.AmbientLight(0xffffff, 1));
    const key = new THREE.DirectionalLight(0xffffff, 0.35);
    key.position.set(18, 30, 22);
    this.scene.add(key);

    this.root = new THREE.Group();
    this.scene.add(this.root);

    this.moreButton = document.createElement("button");
    this.moreButton.type = "button";
    this.moreButton.className = "graph-more graph-more--3d";
    this.moreButton.textContent = "Load older commits";
    this.moreButton.hidden = true;
    this.moreButton.addEventListener("click", () => this.onLoadMore?.());
    this.container.append(this.moreButton);

    this.emptyMessage = document.createElement("p");
    this.emptyMessage.className = "graph-empty graph-empty--3d";
    this.emptyMessage.hidden = true;
    this.container.append(this.emptyMessage);

    this.hoverTip = document.createElement("div");
    this.hoverTip.className = "commit-label-3d commit-label-3d--hover";
    this.hoverTip.hidden = true;
    this.container.append(this.hoverTip);

    this.hud = document.createElement("div");
    this.hud.className = "commit-graph-3d__hud";
    this.legend = document.createElement("div");
    this.legend.className = "commit-graph-3d__legend";
    this.legend.setAttribute("role", "group");
    this.legend.setAttribute("aria-label", "Branch legend");
    this.playbackBar = document.createElement("div");
    this.playbackBar.className = "commit-graph-3d__playback";
    this.playbackBar.innerHTML = `
      <button type="button" data-playback="toggle" aria-label="Play history">▶</button>
      <input type="range" data-playback="scrub" min="0" max="0" value="0" aria-label="History scrubber">
      <span data-playback="status">History</span>
    `;
    this.hud.append(this.legend, this.playbackBar);
    this.container.append(this.hud);

    this.toggleButton = this.playbackBar.querySelector('[data-playback="toggle"]');
    this.scrubber = this.playbackBar.querySelector('[data-playback="scrub"]');
    this.playbackStatus = this.playbackBar.querySelector('[data-playback="status"]');
    this.toggleButton.addEventListener("click", () => {
      if (this.playback.playing) this.pausePlayback({ keepReveal: true });
      else this.startPlayback();
    });
    const onScrub = () => {
      const index = Number(this.scrubber.value);
      this.pausePlayback({ keepReveal: true, skipUi: true });
      this.setPlaybackIndex(index, { select: true, focus: true });
    };
    this.scrubber.addEventListener("input", onScrub);

    this.hint = document.createElement("p");
    this.hint.className = "commit-graph-3d__hint";
    this.hint.textContent = "Drag to orbit · Scroll to zoom · Click a commit · Double-click to focus · ↑↓ parents/children";
    this.container.append(this.hint);

    this.onPointerDown = this.handlePointerDown.bind(this);
    this.onPointerMove = this.handlePointerMove.bind(this);
    this.onPointerUp = this.handlePointerUp.bind(this);
    this.onPointerLeave = this.handlePointerLeave.bind(this);
    this.onDblClick = this.handleDblClick.bind(this);
    this.onKeyDown = this.handleKeyDown.bind(this);
    this.onResize = this.resize.bind(this);

    this.renderer.domElement.addEventListener("pointerdown", this.onPointerDown);
    this.renderer.domElement.addEventListener("pointermove", this.onPointerMove);
    this.renderer.domElement.addEventListener("pointerup", this.onPointerUp);
    this.renderer.domElement.addEventListener("pointerleave", this.onPointerLeave);
    this.renderer.domElement.addEventListener("dblclick", this.onDblClick);
    this.renderer.domElement.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("resize", this.onResize);
    this.resize();
  }

  setActive(active) {
    this.active = Boolean(active);
    this.container.hidden = !this.active;
    if (this.active) {
      this.resize();
      this.controls.update();
      this.startLoop();
      this.renderer.domElement.focus({ preventScroll: true });
      if (this.selectedHash) this.focusCommit(this.selectedHash, { animate: true, distance: 16 });
    } else {
      this.hoverTip.hidden = true;
      this.clearHover();
      this.cameraTween = null;
      this.pausePlayback({ resetReveal: true });
    }
  }

  setData({ commits = [], branches = [], total = 0, loading = false, query = "" } = {}) {
    const previousFirst = this.commits[0]?.hash;
    const previousCount = this.commits.length;
    const filterChanged =
      this.query !== query
      || previousFirst !== commits[0]?.hash
      || (previousCount > 0 && commits.length < previousCount);
    this.commits = commits;
    this.branches = branches;
    this.total = total;
    this.loading = loading;
    this.query = query;
    if (filterChanged || commits.length === 0) {
      this._hasFittedOnce = false;
      this.isolatedBranch = null;
      this.pausePlayback({ resetReveal: true });
    }
    this.rebuild();
  }

  setSelected(hash, { focus = false } = {}) {
    this.selectedHash = hash || null;
    this.relatedSet = this.selectedHash
      ? this.collectRelated(this.selectedHash)
      : new Set();
    this.applySelectionStyles();
    if (focus && this.selectedHash) {
      this.focusCommit(this.selectedHash, { animate: true, distance: 16 });
    }
  }

  zoomIn() {
    this.dolly(0.82);
  }

  zoomOut() {
    this.dolly(1.22);
  }

  resetView() {
    this.cameraTween = null;
    this.isolatedBranch = null;
    this.pausePlayback({ resetReveal: true });
    this.updateLegend();
    this.applySelectionStyles();
    this.fitCamera(true);
  }

  resize() {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.labelRenderer.setSize(width, height);
  }

  dispose() {
    this.active = false;
    this.pausePlayback({ resetReveal: true });
    cancelAnimationFrame(this.frame);
    window.removeEventListener("resize", this.onResize);
    this.renderer.domElement.removeEventListener("pointerdown", this.onPointerDown);
    this.renderer.domElement.removeEventListener("pointermove", this.onPointerMove);
    this.renderer.domElement.removeEventListener("pointerup", this.onPointerUp);
    this.renderer.domElement.removeEventListener("pointerleave", this.onPointerLeave);
    this.renderer.domElement.removeEventListener("dblclick", this.onDblClick);
    this.renderer.domElement.removeEventListener("keydown", this.onKeyDown);
    this.controls.dispose();
    this.clearSceneContent();
    this.sharedSphere.dispose();
    this.sharedMerge.dispose();
    this.renderer.dispose();
    this.container.replaceChildren();
  }

  startLoop() {
    cancelAnimationFrame(this.frame);
    const tick = () => {
      if (!this.active) return;
      const delta = this.clock.getDelta();
      this.pulsePhase += delta;
      this.updateCameraTween(delta);
      this.updatePulseAnimation();
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      this.labelRenderer.render(this.scene, this.camera);
      this.frame = requestAnimationFrame(tick);
    };
    this.clock.start();
    this.frame = requestAnimationFrame(tick);
  }

  dolly(factor) {
    const direction = new THREE.Vector3()
      .subVectors(this.camera.position, this.controls.target)
      .multiplyScalar(factor);
    const next = this.controls.target.clone().add(direction);
    const distance = next.distanceTo(this.controls.target);
    if (distance < this.controls.minDistance || distance > this.controls.maxDistance) return;
    this.camera.position.copy(next);
    this.controls.update();
  }

  clearSceneContent() {
    for (const label of this.labelObjects) {
      label.element?.remove();
    }
    this.labelObjects = [];
    this.tubeMeshes = [];
    while (this.root.children.length) {
      const child = this.root.children[0];
      this.root.remove(child);
      child.traverse?.((object) => {
        if (object.geometry && object.geometry !== this.sharedSphere && object.geometry !== this.sharedMerge) {
          object.geometry.dispose();
        }
        if (object.material) {
          if (Array.isArray(object.material)) object.material.forEach((item) => item.dispose());
          else object.material.dispose();
        }
      });
    }
    this.nodeMeshes.clear();
    this.childrenByParent.clear();
    this.laneByHash.clear();
    this.worldByHash.clear();
    this.highlightEdges = null;
    this.hoverEdges = null;
  }

  rebuild() {
    this.clearSceneContent();
    this.moreButton.disabled = this.loading;
    this.moreButton.hidden = this.commits.length === 0 || this.commits.length >= this.total;
    this.hoverTip.hidden = true;
    this.hoverHash = null;
    this.hoverRelatedSet = new Set();

    if (this.commits.length === 0) {
      this.emptyMessage.hidden = false;
      this.emptyMessage.textContent = this.query
        ? "No commits match this search."
        : "This repository has no commits to display.";
      this.legend.replaceChildren();
      this.updatePlaybackUi();
      return;
    }

    this.emptyMessage.hidden = true;
    const positions = assignLanes(this.commits);
    const branchHeads = new Map();
    for (const branch of this.branches) {
      if (!branchHeads.has(branch.headHash)) branchHeads.set(branch.headHash, []);
      branchHeads.get(branch.headHash).push(branch.name);
    }

    this.childrenByParent = new Map();
    for (const commit of this.commits) {
      for (const parent of commit.parents) {
        if (!this.childrenByParent.has(parent)) this.childrenByParent.set(parent, []);
        this.childrenByParent.get(parent).push(commit.hash);
      }
    }

    this.branchLaneMap = new Map();
    const world = new Map();
    for (const commit of this.commits) {
      const { lane, row } = positions.get(commit.hash);
      const meta = {
        lane,
        row,
        x: lane * LANE_GAP,
        y: -row * ROW_GAP,
        z: lane * DEPTH_GAP,
        isMerge: commit.parents.length > 1,
        isHead: branchHeads.has(commit.hash),
        branchNames: branchHeads.get(commit.hash) || [],
      };
      world.set(commit.hash, meta);
      this.laneByHash.set(commit.hash, lane);
      if (meta.isHead) {
        for (const name of meta.branchNames) this.branchLaneMap.set(name, lane);
      }
      for (const name of commit.branches || []) {
        if (!this.branchLaneMap.has(name)) this.branchLaneMap.set(name, lane);
      }
    }
    for (const branch of this.branches) {
      if (this.branchLaneMap.has(branch.name)) continue;
      const headMeta = world.get(branch.headHash);
      if (headMeta) this.branchLaneMap.set(branch.name, headMeta.lane);
    }
    this.worldByHash = world;

    // Playback order: oldest → newest (reverse of API graph_order which is tip-first).
    this.playback.order = [...this.commits].reverse().map((commit) => commit.hash);
    if (!Number.isFinite(this.playback.revealCount) || this.playback.revealCount > this.playback.order.length) {
      this.playback.revealCount = this.playback.order.length;
      this.playback.index = Math.max(0, this.playback.order.length - 1);
    }
    this.scrubber.max = String(Math.max(0, this.playback.order.length - 1));
    this.scrubber.value = String(this.playback.index);

    const hadContent = this._hasFittedOnce;
    this.drawEdges(world);
    this.drawNodes(world);
    this.drawLaneGuides(world);
    this.drawTimeAxis(world);
    this.updateLegend();
    this.relatedSet = this.selectedHash ? this.collectRelated(this.selectedHash) : new Set();
    this.applySelectionStyles();
    this.updatePlaybackUi();
    if (!hadContent) {
      this.fitCamera(false);
      this._hasFittedOnce = true;
    }
  }

  updateLegend() {
    this.legend.replaceChildren();
    const allButton = document.createElement("button");
    allButton.type = "button";
    allButton.className = `commit-graph-3d__legend-item${this.isolatedBranch === null ? " is-active" : ""}`;
    allButton.dataset.branch = "";
    const allSwatch = document.createElement("span");
    allSwatch.className = "commit-graph-3d__swatch commit-graph-3d__swatch--all";
    const allLabel = document.createElement("span");
    allLabel.textContent = "All";
    allButton.append(allSwatch, allLabel);
    allButton.addEventListener("click", () => this.setIsolatedBranch(null));
    this.legend.append(allButton);

    const entries = [...this.branchLaneMap.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    for (const [name, lane] of entries) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `commit-graph-3d__legend-item${this.isolatedBranch === name ? " is-active" : ""}`;
      button.dataset.branch = name;
      button.dataset.lane = String(lane);
      button.title = name;
      const label = name.length > 14 ? `${name.slice(0, 12)}…` : name;
      const swatch = document.createElement("span");
      swatch.className = "commit-graph-3d__swatch";
      swatch.style.backgroundColor = colorForLane(lane);
      const labelElement = document.createElement("span");
      labelElement.textContent = label;
      button.append(swatch, labelElement);
      button.addEventListener("click", () => {
        this.setIsolatedBranch(this.isolatedBranch === name ? null : name);
      });
      this.legend.append(button);
    }
  }

  setIsolatedBranch(branchName) {
    this.isolatedBranch = branchName || null;
    this.updateLegend();
    this.applySelectionStyles();
  }

  collectRelated(hash) {
    const related = new Set([hash]);
    const commit = this.commits.find((item) => item.hash === hash);
    if (!commit) return related;
    for (const parent of commit.parents) related.add(parent);
    for (const child of this.childrenByParent.get(hash) || []) related.add(child);
    return related;
  }

  drawEdges(world) {
    const chainsByLane = new Map();
    const mergePositions = [];

    const mergeSegments = [];

    for (const commit of this.commits) {
      const current = world.get(commit.hash);
      for (const [parentIndex, parentHash] of commit.parents.entries()) {
        const parent = world.get(parentHash);
        if (!parent) continue;
        if (parentIndex === 0) {
          if (!chainsByLane.has(current.lane)) chainsByLane.set(current.lane, []);
          chainsByLane.get(current.lane).push({
            fromHash: commit.hash,
            toHash: parentHash,
            from: new THREE.Vector3(current.x, current.y, current.z),
            to: new THREE.Vector3(parent.x, parent.y, parent.z),
          });
        } else {
          mergeSegments.push({
            fromHash: commit.hash,
            toHash: parentHash,
            positions: [
              current.x, current.y, current.z,
              parent.x, parent.y, parent.z,
            ],
          });
        }
      }
    }

    for (const [lane, segments] of chainsByLane) {
      for (const segment of segments) {
        const curve = new THREE.LineCurve3(segment.from, segment.to);
        const tubularSegments = Math.max(4, Math.ceil(segment.from.distanceTo(segment.to) * 2));
        const geometry = new THREE.TubeGeometry(curve, tubularSegments, TUBE_RADIUS, 6, false);
        const material = new THREE.MeshBasicMaterial({
          color: colorForLane(lane),
          transparent: true,
          opacity: 0.72,
        });
        const tube = new THREE.Mesh(geometry, material);
        tube.name = `tube-lane-${lane}`;
        tube.userData.isGraphEdge = true;
        tube.userData.lane = lane;
        tube.userData.fromHash = segment.fromHash;
        tube.userData.toHash = segment.toHash;
        this.root.add(tube);
        this.tubeMeshes.push(tube);
      }
    }

    for (const segment of mergeSegments) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(segment.positions, 3));
      const material = new THREE.LineDashedMaterial({
        color: "#6d625b",
        dashSize: 0.55,
        gapSize: 0.3,
        transparent: true,
        opacity: 0.85,
      });
      const lines = new THREE.LineSegments(geometry, material);
      lines.computeLineDistances();
      lines.name = "edges-merge";
      lines.userData.isGraphEdge = true;
      lines.userData.fromHash = segment.fromHash;
      lines.userData.toHash = segment.toHash;
      this.root.add(lines);
    }

    this.highlightEdges = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: "#fa4b2b", transparent: true, opacity: 1 }),
    );
    this.highlightEdges.visible = false;
    this.root.add(this.highlightEdges);

    this.hoverEdges = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: "#4f79a1", transparent: true, opacity: 0.9 }),
    );
    this.hoverEdges.visible = false;
    this.root.add(this.hoverEdges);
  }

  drawNodes(world) {
    const labelEvery = this.commits.length <= 60 ? 5 : Math.ceil(this.commits.length / 12);

    for (const commit of this.commits) {
      const meta = world.get(commit.hash);
      const color = new THREE.Color(colorForLane(meta.lane));
      const radius = meta.isMerge ? MERGE_RADIUS : meta.isHead ? HEAD_RADIUS : NODE_RADIUS;
      const geometry = meta.isMerge ? this.sharedMerge : this.sharedSphere;
      const material = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 1,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.scale.setScalar(radius);
      mesh.position.set(meta.x, meta.y, meta.z);

      const halo = new THREE.Mesh(
        geometry,
        new THREE.MeshBasicMaterial({
          color: "#ffffff",
          transparent: true,
          opacity: 0.22,
          depthWrite: false,
        }),
      );
      halo.scale.setScalar(1.35);
      halo.userData.isHalo = true;
      mesh.add(halo);

      const ring = new THREE.Mesh(
        new THREE.RingGeometry(1.15, 1.45, 32),
        new THREE.MeshBasicMaterial({
          color: "#fa4b2b",
          transparent: true,
          opacity: 0,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      ring.rotation.x = Math.PI / 2;
      ring.name = "selection-ring";
      mesh.add(ring);

      mesh.userData = {
        hash: commit.hash,
        commit,
        meta,
        baseColor: color.clone(),
        baseRadius: radius,
        halo,
        ring,
      };
      this.root.add(mesh);
      this.nodeMeshes.set(commit.hash, mesh);

      if (meta.isHead) {
        this.addLabel(mesh, commit, meta, "head");
      } else if (meta.isMerge) {
        this.addLabel(mesh, commit, meta, "merge");
      } else if (meta.row % labelEvery === 0) {
        this.addLabel(mesh, commit, meta, "hash");
      }
    }
  }

  drawLaneGuides(world) {
    const lanes = new Set([...world.values()].map((item) => item.lane));
    if (lanes.size === 0) return;

    const rows = this.commits.length;
    const yTop = 2;
    const yBottom = -((rows - 1) * ROW_GAP) - 2;

    for (const lane of lanes) {
      const x = lane * LANE_GAP;
      const z = lane * DEPTH_GAP;
      const geometry = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(x, yTop, z),
        new THREE.Vector3(x, yBottom, z),
      ]);
      const material = new THREE.LineBasicMaterial({
        color: colorForLane(lane),
        transparent: true,
        opacity: 0.1,
      });
      const line = new THREE.Line(geometry, material);
      line.userData.isLaneGuide = true;
      line.userData.lane = lane;
      this.root.add(line);
    }
  }

  drawTimeAxis(world) {
    if (this.commits.length === 0) return;

    const dated = this.commits
      .filter((commit) => Number.isFinite(commit.committedAt))
      .map((commit) => ({
        commit,
        meta: world.get(commit.hash),
      }))
      .filter((item) => item.meta);

    if (!dated.length) return;

    const tickCount = Math.min(6, Math.max(2, Math.ceil(dated.length / 8)));
    const step = Math.max(1, Math.floor((dated.length - 1) / (tickCount - 1)));
    const picked = [];
    for (let index = 0; index < dated.length; index += step) {
      picked.push(dated[index]);
    }
    const last = dated[dated.length - 1];
    if (picked[picked.length - 1]?.commit.hash !== last.commit.hash) picked.push(last);

    const axisX = -2.8;
    const axisZ = -2.2;
    const yTop = picked[0].meta.y + 1.5;
    const yBottom = picked[picked.length - 1].meta.y - 1.5;
    const axisGeometry = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(axisX, yTop, axisZ),
      new THREE.Vector3(axisX, yBottom, axisZ),
    ]);
    const axisMaterial = new THREE.LineBasicMaterial({
      color: "#8d8988",
      transparent: true,
      opacity: 0.35,
    });
    this.root.add(new THREE.Line(axisGeometry, axisMaterial));

    for (const { commit, meta } of picked) {
      const tickGeometry = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(axisX - 0.35, meta.y, axisZ),
        new THREE.Vector3(axisX + 0.35, meta.y, axisZ),
      ]);
      this.root.add(new THREE.Line(
        tickGeometry,
        new THREE.LineBasicMaterial({ color: "#8d8988", transparent: true, opacity: 0.45 }),
      ));

      const element = document.createElement("div");
      element.className = "commit-label-3d commit-label-3d--time";
      element.textContent = new Date(commit.committedAt * 1000).toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      });
      const label = new CSS2DObject(element);
      label.position.set(axisX - 1.6, meta.y, axisZ);
      this.root.add(label);
      this.labelObjects.push(label);
    }
  }

  addLabel(mesh, commit, meta, kind) {
    const element = document.createElement("div");
    element.className = `commit-label-3d commit-label-3d--${kind}`;
    if (kind === "head") {
      const names = meta.branchNames.join(", ");
      element.textContent = names.length > 18 ? `${names.slice(0, 15)}…` : names;
      element.title = meta.branchNames.join(", ");
    } else if (kind === "merge") {
      element.textContent = "merge";
    } else {
      element.textContent = commit.hash.slice(0, 7);
    }
    const label = new CSS2DObject(element);
    label.position.set(0, kind === "head" ? 1.55 : 1.25, 0);
    mesh.add(label);
    this.labelObjects.push(label);
  }

  addSelectionLabel(mesh, commit) {
    const element = document.createElement("div");
    element.className = "commit-label-3d commit-label-3d--selected";
    const subject = commit.subject || "(no subject)";
    const shortSubject = subject.length > 42 ? `${subject.slice(0, 39)}…` : subject;
    const hash = document.createElement("strong");
    hash.textContent = commit.hash.slice(0, 7);
    const author = document.createElement("div");
    author.className = "commit-label-3d__author";
    author.append(createAuthorAvatar({
      name: commit.author,
      email: commit.authorEmail,
      className: "author-avatar--3d",
    }));
    const authorName = document.createElement("span");
    authorName.textContent = commit.author || "Unknown author";
    author.append(authorName);
    const subjectLabel = document.createElement("span");
    subjectLabel.textContent = shortSubject;
    element.append(hash, author, subjectLabel);
    const label = new CSS2DObject(element);
    label.position.set(0, 2.05, 0);
    label.name = "selection-label";
    mesh.add(label);
    this.labelObjects.push(label);
  }

  isRevealed(hash) {
    if (!Number.isFinite(this.playback.revealCount)) return true;
    if (this.playback.revealCount >= this.playback.order.length) return true;
    const orderIndex = this.playback.order.indexOf(hash);
    if (orderIndex === -1) return true;
    return orderIndex <= this.playback.index;
  }

  applySelectionStyles() {
    const focusActive = Boolean(this.selectedHash);
    const isolateActive = Boolean(this.isolatedBranch);
    const isolatedLane = isolateActive ? this.branchLaneMap.get(this.isolatedBranch) : null;

    for (const mesh of this.nodeMeshes.values()) {
      const { baseColor, hash, commit, baseRadius, halo, ring, meta } = mesh.userData;
      const selected = hash === this.selectedHash;
      const related = this.relatedSet.has(hash);
      const hovered = hash === this.hoverHash;
      const hoverRelated = this.hoverRelatedSet.has(hash);
      const revealed = this.isRevealed(hash);
      const branchMatch = !isolateActive
        || (Array.isArray(commit.branches) && commit.branches.includes(this.isolatedBranch))
        || meta.branchNames.includes(this.isolatedBranch);

      mesh.visible = revealed;
      if (!revealed) continue;

      if (selected) mesh.material.color.set("#fa4b2b");
      else if (related || hoverRelated) mesh.material.color.set("#f08a72");
      else mesh.material.color.copy(baseColor);

      const dimmed = (focusActive && !related && !hovered) || (isolateActive && !branchMatch);
      mesh.material.opacity = dimmed ? 0.16 : hovered ? 0.95 : 1;
      halo.material.opacity = selected ? 0.42 : hovered ? 0.34 : related || hoverRelated ? 0.28 : 0.14;
      ring.material.opacity = selected ? 0.85 : 0;

      let scale = baseRadius;
      if (selected) scale *= 1.38;
      else if (hovered) scale *= 1.22;
      else if (related || hoverRelated) scale *= 1.1;
      else if (isolateActive && branchMatch) scale *= 1.06;
      mesh.scale.setScalar(scale);
      mesh.userData.displayScale = scale;

      const existing = mesh.children.find((child) => child.name === "selection-label");
      if (existing) {
        mesh.remove(existing);
        existing.element?.remove();
        this.labelObjects = this.labelObjects.filter((item) => item !== existing);
      }
      if (selected) this.addSelectionLabel(mesh, commit);
    }

    for (const child of this.root.children) {
      if (child.userData?.isGraphEdge) {
        const endpointsVisible = this.isRevealed(child.userData.fromHash)
          && this.isRevealed(child.userData.toHash);
        child.visible = endpointsVisible;
        if (!endpointsVisible) continue;
        const lane = child.userData.lane;
        const laneDimmed = isolateActive && lane !== undefined && lane !== isolatedLane;
        if (child.name === "edges-merge") {
          child.material.opacity = focusActive || isolateActive ? 0.12 : 0.85;
        } else {
          child.material.opacity = laneDimmed ? 0.08 : focusActive ? 0.28 : 0.72;
        }
      }
      if (child.userData?.isLaneGuide) {
        const laneDimmed = isolateActive && child.userData.lane !== isolatedLane;
        child.material.opacity = laneDimmed ? 0.03 : 0.1;
      }
    }

    this.updateLinkLines(this.highlightEdges, this.selectedHash, "#fa4b2b");
    this.updateLinkLines(
      this.hoverEdges,
      this.hoverHash && this.hoverHash !== this.selectedHash ? this.hoverHash : null,
      "#4f79a1",
    );
  }

  updateLinkLines(lineObject, hash, color) {
    if (!lineObject) return;
    if (!hash || !this.isRevealed(hash)) {
      lineObject.visible = false;
      return;
    }
    const mesh = this.nodeMeshes.get(hash);
    if (!mesh) {
      lineObject.visible = false;
      return;
    }

    const points = [];
    const commit = mesh.userData.commit;
    const origin = mesh.position;
    for (const parentHash of commit.parents) {
      const parentMesh = this.nodeMeshes.get(parentHash);
      if (!parentMesh || !this.isRevealed(parentHash)) continue;
      points.push(origin.x, origin.y, origin.z, parentMesh.position.x, parentMesh.position.y, parentMesh.position.z);
    }
    for (const childHash of this.childrenByParent.get(hash) || []) {
      const childMesh = this.nodeMeshes.get(childHash);
      if (!childMesh || !this.isRevealed(childHash)) continue;
      points.push(childMesh.position.x, childMesh.position.y, childMesh.position.z, origin.x, origin.y, origin.z);
    }

    lineObject.geometry.dispose();
    lineObject.geometry = new THREE.BufferGeometry();
    lineObject.geometry.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
    lineObject.material.color.set(color);
    lineObject.visible = points.length > 0;
  }

  updatePulseAnimation() {
    if (!this.selectedHash) return;
    const mesh = this.nodeMeshes.get(this.selectedHash);
    if (!mesh || !mesh.visible) return;
    const pulse = 1 + Math.sin(this.pulsePhase * 3.2) * 0.06;
    mesh.scale.setScalar((mesh.userData.displayScale || mesh.userData.baseRadius) * pulse);
    if (mesh.userData.ring) {
      mesh.userData.ring.material.opacity = 0.45 + (Math.sin(this.pulsePhase * 3.2) + 1) * 0.25;
      mesh.userData.ring.scale.setScalar(1 + Math.sin(this.pulsePhase * 2.4) * 0.08);
    }
  }

  startPlayback() {
    if (this.playback.order.length === 0) return;
    if (this.playback.index >= this.playback.order.length - 1) {
      this.playback.index = 0;
    }
    this.playback.playing = true;
    this.setPlaybackIndex(this.playback.index, { select: true, focus: true });
    this.updatePlaybackUi();
    clearInterval(this.playback.timer);
    this.playback.timer = setInterval(() => {
      if (!this.playback.playing) return;
      if (this.playback.index >= this.playback.order.length - 1) {
        this.pausePlayback({ keepReveal: true });
        return;
      }
      this.setPlaybackIndex(this.playback.index + 1, { select: true, focus: true });
    }, PLAYBACK_INTERVAL_MS);
  }

  pausePlayback({ keepReveal = false, resetReveal = false, skipUi = false } = {}) {
    this.playback.playing = false;
    clearInterval(this.playback.timer);
    this.playback.timer = null;
    if (resetReveal) {
      this.playback.revealCount = this.playback.order.length || Infinity;
      this.playback.index = Math.max(0, (this.playback.order.length || 1) - 1);
      this.applySelectionStyles();
    } else if (!keepReveal && this.playback.order.length) {
      this.playback.revealCount = this.playback.order.length;
    }
    if (!skipUi) this.updatePlaybackUi();
  }

  setPlaybackIndex(index, { select = false, focus = false } = {}) {
    if (!this.playback.order.length) return;
    this.playback.index = Math.max(0, Math.min(this.playback.order.length - 1, index));
    this.playback.revealCount = this.playback.index + 1;
    this.scrubber.value = String(this.playback.index);
    const hash = this.playback.order[this.playback.index];
    this.applySelectionStyles();
    if (select && hash) {
      this.setSelected(hash, { focus });
      this.onSelectCommit?.(hash);
    }
    this.updatePlaybackUi();
  }

  updatePlaybackUi() {
    const total = this.playback.order.length;
    const current = total ? this.playback.index + 1 : 0;
    this.toggleButton.textContent = this.playback.playing ? "❚❚" : "▶";
    this.toggleButton.setAttribute("aria-label", this.playback.playing ? "Pause history" : "Play history");
    this.scrubber.disabled = total === 0;
    this.scrubber.max = String(Math.max(0, total - 1));
    this.scrubber.value = String(Math.min(this.playback.index, Math.max(0, total - 1)));
    this.playbackStatus.textContent = total
      ? `${current} / ${total}`
      : "History";
  }

  fitCamera(animate = true) {
    if (this.nodeMeshes.size === 0) {
      this.animateCamera(new THREE.Vector3(22, 14, 34), new THREE.Vector3(0, 0, 0), animate);
      return;
    }

    const box = new THREE.Box3();
    for (const mesh of this.nodeMeshes.values()) {
      if (mesh.visible) box.expandByObject(mesh);
    }
    if (box.isEmpty()) {
      for (const mesh of this.nodeMeshes.values()) box.expandByObject(mesh);
    }
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 10);
    const distance = Math.max(maxDim * 1.15, 18);
    const nextPosition = new THREE.Vector3(
      center.x + Math.max(distance * 0.7, size.x * 0.5 + 12),
      center.y + distance * 0.2,
      center.z + Math.max(distance * 0.85, size.z * 0.5 + 14),
    );
    this.animateCamera(nextPosition, center, animate);
  }

  focusCommit(hash, { animate = true, distance = 14 } = {}) {
    const mesh = this.nodeMeshes.get(hash);
    if (!mesh || !mesh.visible) return;
    const target = mesh.position.clone();
    const offset = new THREE.Vector3(distance * 0.75, distance * 0.35, distance * 0.95);
    this.animateCamera(target.clone().add(offset), target, animate);
  }

  animateCamera(position, target, animate = true) {
    if (!animate) {
      this.camera.position.copy(position);
      this.controls.target.copy(target);
      this.controls.update();
      this.cameraTween = null;
      return;
    }
    this.cameraTween = {
      startPos: this.camera.position.clone(),
      endPos: position.clone(),
      startTarget: this.controls.target.clone(),
      endTarget: target.clone(),
      t: 0,
      duration: 0.7,
    };
  }

  updateCameraTween(delta = 0.016) {
    if (!this.cameraTween) return;
    this.cameraTween.t += delta / this.cameraTween.duration;
    const t = Math.min(1, this.cameraTween.t);
    const ease = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
    this.camera.position.lerpVectors(this.cameraTween.startPos, this.cameraTween.endPos, ease);
    this.controls.target.lerpVectors(this.cameraTween.startTarget, this.cameraTween.endTarget, ease);
    if (t >= 1) this.cameraTween = null;
  }

  pickNode(event) {
    const bounds = this.renderer.domElement.getBoundingClientRect();
    this.pointer.x = ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
    this.pointer.y = -((event.clientY - bounds.top) / bounds.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const visibleNodes = [...this.nodeMeshes.values()].filter((mesh) => mesh.visible);
    const hits = this.raycaster.intersectObjects(visibleNodes, false);
    return hits[0]?.object || null;
  }

  clearHover() {
    if (!this.hoverHash && this.hoverRelatedSet.size === 0) return;
    this.hoverHash = null;
    this.hoverRelatedSet = new Set();
    this.hoverTip.hidden = true;
    this.applySelectionStyles();
  }

  handlePointerDown(event) {
    if (event.button !== 0) return;
    this.pointerDown = { x: event.clientX, y: event.clientY };
    this.dragMoved = false;
    this.renderer.domElement.focus({ preventScroll: true });
  }

  handlePointerMove(event) {
    if (this.pointerDown) {
      if (Math.hypot(event.clientX - this.pointerDown.x, event.clientY - this.pointerDown.y) > 5) {
        this.dragMoved = true;
        this.pausePlayback({ keepReveal: true });
      }
      return;
    }
    if (!this.active) return;
    const mesh = this.pickNode(event);
    if (!mesh) {
      this.clearHover();
      this.renderer.domElement.style.cursor = "grab";
      return;
    }
    this.renderer.domElement.style.cursor = "pointer";
    const { commit } = mesh.userData;
    const bounds = this.container.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    this.hoverTip.textContent = `${commit.hash.slice(0, 7)} · ${commit.subject || "(no subject)"}`;
    this.hoverTip.hidden = false;
    this.hoverTip.style.left = `${Math.min(x + 14, bounds.width - 200)}px`;
    this.hoverTip.style.top = `${Math.max(y - 12, 8)}px`;

    if (this.hoverHash === commit.hash) return;
    this.hoverHash = commit.hash;
    this.hoverRelatedSet = this.collectRelated(commit.hash);
    this.applySelectionStyles();
  }

  handlePointerLeave() {
    this.pointerDown = null;
    this.dragMoved = false;
    this.clearHover();
    this.renderer.domElement.style.cursor = "grab";
  }

  handlePointerUp(event) {
    if (!this.pointerDown || event.button !== 0) {
      this.pointerDown = null;
      return;
    }
    const wasDrag = this.dragMoved;
    this.pointerDown = null;
    this.dragMoved = false;
    if (wasDrag) return;

    this.pausePlayback({ keepReveal: true });
    const mesh = this.pickNode(event);
    if (!mesh) {
      if (this.selectedHash) {
        this.setSelected(null);
        this.onClearSelection?.();
      }
      return;
    }

    const hash = mesh.userData.hash;
    const now = performance.now();
    const isDouble = this.lastClickHash === hash && now - this.lastClickAt < 320;
    this.lastClickAt = now;
    this.lastClickHash = hash;
    this.setSelected(hash, { focus: isDouble });
    this.onSelectCommit?.(hash);
  }

  handleDblClick(event) {
    event.preventDefault();
    this.pausePlayback({ keepReveal: true });
    const mesh = this.pickNode(event);
    if (!mesh) return;
    const hash = mesh.userData.hash;
    this.setSelected(hash, { focus: true });
    this.onSelectCommit?.(hash);
  }

  handleKeyDown(event) {
    if (!this.active) return;
    if (event.key === "Escape") {
      if (this.playback.playing || this.playback.revealCount < this.playback.order.length) {
        this.pausePlayback({ resetReveal: true });
      }
      if (this.selectedHash) {
        this.setSelected(null);
        this.onClearSelection?.();
      }
      return;
    }

    if (event.key === " " && event.target === this.renderer.domElement) {
      event.preventDefault();
      if (this.playback.playing) this.pausePlayback({ keepReveal: true });
      else this.startPlayback();
      return;
    }

    if (!this.selectedHash) return;
    const selected = this.commits.find((item) => item.hash === this.selectedHash);
    if (!selected) return;

    let nextHash = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      nextHash = selected.parents[0] || null;
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      const children = this.childrenByParent.get(this.selectedHash) || [];
      nextHash = children[0] || null;
    } else if (event.key === "Enter" || event.key === "f") {
      this.focusCommit(this.selectedHash, { animate: true, distance: 14 });
      return;
    }

    if (!nextHash || !this.nodeMeshes.has(nextHash) || !this.isRevealed(nextHash)) return;
    event.preventDefault();
    this.pausePlayback({ keepReveal: true });
    this.setSelected(nextHash, { focus: true });
    this.onSelectCommit?.(nextHash);
  }
}
