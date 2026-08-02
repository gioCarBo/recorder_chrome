const requestBtn = document.getElementById("request-btn");
const errorMessage = document.getElementById("error-msg");
const successMessage = document.getElementById("success-msg");
const description = document.getElementById("description");

errorMessage.setAttribute("role", "alert");
errorMessage.setAttribute("aria-live", "assertive");
errorMessage.setAttribute("aria-atomic", "true");
successMessage.setAttribute("role", "status");
successMessage.setAttribute("aria-live", "polite");
successMessage.setAttribute("aria-atomic", "true");

requestBtn.addEventListener("click", requestMicrophonePermission);

async function requestMicrophonePermission() {
  let stream;
  let granted = false;

  requestBtn.disabled = true;
  requestBtn.setAttribute("aria-busy", "true");
  errorMessage.textContent = "";
  errorMessage.style.display = "none";
  successMessage.style.display = "none";

  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone capture is not available in this browser");
    }

    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    granted = true;
    requestBtn.style.display = "none";
    description.style.display = "none";
    successMessage.style.display = "block";
  } catch (error) {
    errorMessage.textContent = `${error.message || "Microphone permission was not granted"}. Check the extension permission in your browser settings.`;
    errorMessage.style.display = "block";
  } finally {
    stream?.getTracks().forEach((track) => track.stop());
    requestBtn.setAttribute("aria-busy", "false");
    requestBtn.disabled = granted;
  }
}
