import React from 'react';
import {createRoot} from 'react-dom/client';
import {Excalidraw,serializeAsJSON} from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
window.EXCALIDRAW_ASSET_PATH='/excalidraw-assets/';
function Editor(){return React.createElement(Excalidraw,{
  excalidrawAPI(api){window.__spaFixture={
    state(){return {elements:api.getSceneElements().map(e=>({type:e.type,x:e.x,y:e.y,width:e.width,height:e.height,strokeColor:e.strokeColor})),theme:api.getAppState().theme,tool:api.getAppState().activeTool.type}},
    serialize(){return JSON.parse(serializeAsJSON(api.getSceneElements(),api.getAppState(),api.getFiles(),'local'))},
    setTool(type){api.setActiveTool({type})},
  }},
  initialData:{appState:{viewBackgroundColor:'#ffffff',currentItemStrokeColor:'#1e1e1e'}},
})}
createRoot(document.getElementById('editor')).render(React.createElement(Editor));
document.getElementById('preferences').onclick=async()=>{
  const {openPreferences}=await import('./preferences.js'); await openPreferences();
};
