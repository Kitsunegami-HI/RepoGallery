// VRM / VRMA loading (ported from airi stage-ui-three composables/vrm/loader.ts + core.ts).
// Portions Copyright (c) 2024-PRESENT Neko Ayaka (airi, MIT) — see THIRD_PARTY_NOTICES.md
import type { VRM } from '@pixiv/three-vrm'
import type { VRMAnimation } from '@pixiv/three-vrm-animation'
import type { Mesh, Object3D } from 'three'

import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm'
import { VRMAnimationLoaderPlugin, VRMLookAtQuaternionProxy } from '@pixiv/three-vrm-animation'
import { Box3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

let loader: GLTFLoader | null = null

function getLoader(): GLTFLoader {
  if (loader)
    return loader
  loader = new GLTFLoader()
  loader.crossOrigin = 'anonymous'
  loader.register(parser => new VRMLoaderPlugin(parser))
  loader.register(parser => new VRMAnimationLoaderPlugin(parser))
  return loader
}

export interface LoadedVrm {
  vrm: VRM
  /** Model height in metres (bounding box, bind pose). */
  height: number
}

export async function loadVrm(url: string, onProgress?: (ratio: number) => void): Promise<LoadedVrm> {
  const gltf = await getLoader().loadAsync(url, (ev) => {
    if (!onProgress || !ev.total)
      return
    onProgress(Math.min(1, ev.loaded / ev.total))
  })
  const vrm = gltf.userData.vrm as VRM | undefined
  if (!vrm)
    throw new Error(`Not a VRM file: ${url}`)

  // Big perf wins on heavy models.
  VRMUtils.removeUnnecessaryVertices(vrm.scene)
  VRMUtils.combineSkeletons(vrm.scene)
  // VRM0 faces -Z; after this both VRM0 and VRM1 face +Z.
  VRMUtils.rotateVRM0(vrm)

  vrm.scene.traverse((obj: Object3D) => {
    obj.frustumCulled = false
  })

  // Lets .vrma lookAt tracks drive the eyes (our own lookAt target still wins in update()).
  if (vrm.lookAt) {
    const proxy = new VRMLookAtQuaternionProxy(vrm.lookAt)
    proxy.name = 'lookAtQuaternionProxy'
    vrm.scene.add(proxy)
  }

  vrm.scene.updateMatrixWorld(true)
  vrm.springBoneManager?.reset()

  return { vrm, height: computeHeight(vrm.scene) }
}

function computeHeight(root: Object3D): number {
  const box = new Box3()
  const child = new Box3()
  root.updateMatrixWorld(true)
  root.traverse((obj) => {
    const mesh = obj as Mesh
    if (!obj.visible || !mesh.isMesh || !mesh.geometry)
      return
    if (mesh.name.startsWith('VRMC_springBone_collider'))
      return
    if (!mesh.geometry.boundingBox)
      mesh.geometry.computeBoundingBox()
    child.copy(mesh.geometry.boundingBox!).applyMatrix4(mesh.matrixWorld)
    box.union(child)
  })
  const h = box.isEmpty() ? 0 : box.max.y - Math.min(0, box.min.y)
  return h > 0.3 && h < 5 ? h : 1.6
}

export async function loadVRMAnimation(url: string): Promise<VRMAnimation | null> {
  const gltf = await getLoader().loadAsync(url)
  const anims = gltf.userData.vrmAnimations as VRMAnimation[] | undefined
  if (!anims?.length) {
    console.warn('[avatar] no VRM animation in', url)
    return null
  }
  return anims[0]
}
